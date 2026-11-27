#!/usr/bin/env bun
/**
 * Pi Session Importer
 *
 * Scans <home>/.pi/agent/sessions/ for historical Pi JSONL session files and
 * imports them into the observability server as ObsEvents.
 *
 * This lets you see all past Pi sessions in the dashboard — not just ones
 * that ran while the observability server was active.
 *
 * Usage:
 *   bun run adapters/import-pi-sessions.ts
 *   bun run adapters/import-pi-sessions.ts --dry-run   # Preview only
 *   bun run adapters/import-pi-sessions.ts --since 7   # Last 7 days only
 *
 * Rebuilt events point at their log position and hold no message text (REQ-007).
 *
 * Environment:
 *   OBS_SERVER_URL   (default: http://127.0.0.1:43190)
 *   OBS_AUTH_TOKEN   (required; no default)
 *   PI_SESSION_DIR   (default: <home>/.pi/agent/sessions)
 *
 * Design:
 *   - Each Pi JSONL session file becomes one rebuilt session in the store
 *   - Producer, epoch and sequence come from the log, so re-running adds zero events
 *   - No message text, tool argument or result is copied; each event carries a locator to its log position
 *   - Processes sessions oldest-first so the timeline is coherent
 */

import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { parseLog, rebuildEvents } from "../apps/observability/readers/backfill.ts";
import { defaultProjectIdentity } from "./shared/project-identity.ts";
import { machineIdOrUnavailable } from "./shared/machine-id.ts";

const SERVER = process.env.OBS_SERVER_URL ?? "http://127.0.0.1:43190";
const TOKEN = process.env.OBS_AUTH_TOKEN ?? "";
const PI_SESSION_DIR = process.env.PI_SESSION_DIR ?? join(process.env.HOME || "~", ".pi", "agent", "sessions");
const DRY_RUN = process.argv.includes("--dry-run");
const SINCE_DAYS = (() => {
  const idx = process.argv.indexOf("--since");
  if (idx >= 0 && idx + 1 < process.argv.length) return parseInt(process.argv[idx + 1], 10);
  return 0;
})();

// ─── Session file discovery ─────────────────────────────────────────────────

interface SessionFile {
  path: string;
  sessionId: string;
  cwd: string;
  timestamp: string;
  entries: any[];
}

function discoverSessions(): SessionFile[] {
  const results: SessionFile[] = [];

  if (!existsSync(PI_SESSION_DIR)) {
    console.error(`✗ Session directory not found: ${PI_SESSION_DIR}`);
    return results;
  }

  const workDirs = readdirSync(PI_SESSION_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => join(PI_SESSION_DIR, d.name));

  for (const dir of workDirs) {
    const files = readdirSync(dir).filter(f => f.endsWith(".jsonl"));
    for (const file of files) {
      const fullPath = join(dir, file);
      const lines = readFileSync(fullPath, "utf-8").split("\n").filter(Boolean);
      if (lines.length === 0) continue;

      // Parse header to get session metadata
      let sessionId = basename(file).replace(/^.*?[a-f0-9-]{36}/, "$&").match(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/)?.[0] || "";
      let cwd = "";
      let timestamp = "";

      const parsed: any[] = [];
      for (const line of lines) {
        try {
          const entry = JSON.parse(line);
          parsed.push(entry);
          if (entry.type === "session") {
            sessionId = sessionId || entry.id || "";
            cwd = entry.cwd || "";
            timestamp = entry.timestamp || "";
          }
        } catch { /* skip malformed */ }
      }

      if (!sessionId || parsed.length < 2) continue;

      // Check age filter
      if (SINCE_DAYS > 0 && timestamp) {
        const age = (Date.now() - new Date(timestamp).getTime()) / 86400000;
        if (age > SINCE_DAYS) continue;
      }

      results.push({ path: fullPath, sessionId, cwd, timestamp, entries: parsed });
    }
  }

  // Sort by timestamp (oldest first)
  results.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return results;
}

// ─── Event rebuild ──────────────────────────────────────────────────────────
// Sessions are rebuilt by apps/observability/readers/backfill.ts: pointers, not copies. Events are marked
// rebuilt, point at their log position, hold no message text, and take their identity from the log, so a
// second run adds nothing. The folder becomes a placeholder project identity kept in local state.

function rebuildFor(sf: SessionFile): any[] {
  const project_id = sf.cwd ? defaultProjectIdentity().identify(sf.sessionId, sf.cwd) : undefined;
  const { events, gaps } = rebuildEvents(parseLog(readFileSync(sf.path, "utf-8")), { session_id: sf.sessionId, machine_id: machineIdOrUnavailable(), harness: "pi", project_id });
  if (gaps.length > 0) console.log(`   ${gaps.length} log line(s) could not be rebuilt and stay gaps`);
  return events;
}

// ─── POST to server ─────────────────────────────────────────────────────────

async function postEvents(events: any[], sessionLabel: string): Promise<void> {
  if (DRY_RUN) {
    console.log(`  [dry-run] Would POST ${events.length} events for ${sessionLabel}`);
    return;
  }

  // Batch in chunks of 500
  for (let i = 0; i < events.length; i += 500) {
    const batch = events.slice(i, i + 500);
    try {
      const res = await fetch(`${SERVER}/events`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
        },
        body: JSON.stringify(batch),
      });
      if (!res.ok) {
        const err = await res.text().catch(() => "unknown");
        console.error(`  ✗ HTTP ${res.status}: ${err.slice(0, 200)}`);
        return;
      }
      const result = await res.json();
      console.log(`  ✓ ${result.accepted}/${batch.length} accepted (${result.ignored} repeats, ${result.refused?.length || 0} refused)`);
    } catch (err: any) {
      console.error(`  ✗ Network error: ${err.message}`);
      return;
    }
  }
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\n🔍 Scanning Pi sessions in ${PI_SESSION_DIR}...`);
  const sessions = discoverSessions();
  console.log(`   Found ${sessions.length} session files\n`);

  if (sessions.length === 0) {
    console.log("   Nothing to import.\n");
    return;
  }

  let totalEvents = 0;

  for (const sf of sessions) {
    const label = `${sf.sessionId.slice(0, 12)}… (${basename(sf.path)})`;
    console.log(`📄 ${label}`);

    const events = rebuildFor(sf);
    totalEvents += events.length;

    if (DRY_RUN) {
      console.log(`   → ${events.length} events would be generated`);
      // Show first few event types
      const types = events.map((e: any) => e.name);
      const counts: Record<string, number> = {};
      for (const t of types) counts[t] = (counts[t] || 0) + 1;
      console.log(`   Event types: ${JSON.stringify(counts)}`);
    } else {
      await postEvents(events, label);
    }
  }

  console.log(`\n${DRY_RUN ? "🔍 Dry-run" : "✅ Import"} complete: ${sessions.length} sessions, ${totalEvents} total events.\n`);
}

main().catch(err => { console.error("Fatal:", err); process.exit(1); });
