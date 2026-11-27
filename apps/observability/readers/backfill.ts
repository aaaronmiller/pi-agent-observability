/**
 * Backfill (REQ-007, data-model.md `Event.rebuilt`, `Event.locator`): a session that ran with no adapter is rebuilt from
 * its own log. Each rebuilt event is marked rebuilt, points at its log position, and holds no transcript text. Identity is
 * derived from the log, so a second run adds nothing: producer `backfill-<session>`, epoch 1, sequence = position in the
 * rebuilt list. A part of the log that cannot be read stays a recorded gap, never invented.
 */
import type { EventStore } from "../db.js";
import { ENVELOPE_VERSION } from "../../../shared/envelope.js";
import { redactValue } from "../../../adapters/shared/redact.js";
import { recordOwnEvent } from "../intake.js";

export type BackfillOptions = { session_id: string; machine_id: string; harness: string; project_id?: string };
export type RebuiltEvent = Record<string, unknown> & { rebuilt: true; seq: number; locator: string };
export type LogLine = { position: number; entry: any } | { position: number; unreadable: true };

/** Parses a log kept as one JSON record per line; a line that cannot be parsed is kept as unreadable with its position. */
export function parseLog(text: string): LogLine[] {
  const out: LogLine[] = [];
  text.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    try { out.push({ position: i + 1, entry: JSON.parse(line) }); } catch { out.push({ position: i + 1, unreadable: true }); }
  });
  return out;
}

export function rebuildEvents(lines: LogLine[], o: BackfillOptions): { events: RebuiltEvent[]; gaps: { position: number; reason: string }[] } {
  const events: RebuiltEvent[] = [];
  const gaps: { position: number; reason: string }[] = [];
  let provider = "", model = "";
  const push = (position: number, at: string, name: string, payload: Record<string, unknown>) => {
    events.push({
      envelope_version: ENVELOPE_VERSION, producer_id: `backfill-${o.session_id}`, producer_epoch: 1, seq: events.length, source: "backfill",
      machine_id: o.machine_id, harness: o.harness, session_id: o.session_id, ...(o.project_id ? { project_id: o.project_id } : {}),
      occurred_at: at, kind: "discovery", name, rebuilt: true, locator: `${o.harness}:${o.session_id}#${position}`,
      payload: redactValue(payload) as Record<string, unknown>,
    } as RebuiltEvent);
  };
  for (const l of lines) {
    if ("unreadable" in l) { gaps.push({ position: l.position, reason: "log line could not be read" }); continue; }
    const e = l.entry ?? {};
    const at = typeof e.timestamp === "string" ? e.timestamp : typeof e.message?.timestamp === "number" ? new Date(e.message.timestamp).toISOString() : null;
    if (!at) { gaps.push({ position: l.position, reason: "log line has no time" }); continue; }
    if (e.type === "session") push(l.position, at, "session.start", { reason: "rebuilt" });
    else if (e.type === "model_change") { provider = e.provider ?? provider; model = e.modelId ?? model; push(l.position, at, "model.change", { provider, model }); }
    else if (e.type === "message") {
      const m = e.message ?? {};
      if (m.role === "user") push(l.position, at, "message.user", { images_count: Array.isArray(m.content) ? m.content.filter((b: any) => b?.type === "image").length : 0 });
      else if (m.role === "assistant") {
        const calls: any[] = Array.isArray(m.content) ? m.content.filter((b: any) => b?.type === "toolCall") : [];
        for (const c of calls) push(l.position, at, "tool.start", { tool_call_id: String(c.id ?? ""), tool_name: String(c.name ?? "unknown") });
        const u = m.usage ?? {};
        push(l.position, at, "model.call", { provider, model, stop_reason: m.stopReason ?? "unavailable", usage: { input: u.input ?? 0, output: u.output ?? 0, cache_read: u.cacheRead ?? 0, cache_write: u.cacheWrite ?? 0, total_tokens: u.totalTokens ?? 0 }, tool_call_count: calls.length });
      } else if (m.role === "toolResult") {
        push(l.position, at, "tool.end", { tool_call_id: String(m.toolCallId ?? ""), tool_name: String(m.toolName ?? "unknown"), tool_outcome: m.isError === true ? "failed" : m.isError === false ? "succeeded" : "unknown", ...(m.isError === true ? { failure_type: "error" } : {}) });
      }
    }
  }
  return { events, gaps };
}

/** Rebuilds a session into the store; returns how many events were added and how many gaps are recorded. */
export function backfillSession(store: EventStore, text: string, o: BackfillOptions, now: () => string = () => new Date().toISOString()): { added: number; gaps: number } {
  const { events, gaps } = rebuildEvents(parseLog(text), o);
  let added = 0;
  for (const e of events) if (store.insert(e as any, now()) === "accepted") added++;
  const known = new Set(store.allEvents().filter((x) => x.name === "gap.found" && x.source === "events-intake").map((x) => `${(x.payload as any).session_id}#${(x.payload as any).position}`));
  let newGaps = 0;
  for (const g of gaps) {
    if (known.has(`${o.session_id}#${g.position}`)) continue;
    recordOwnEvent(store, "gap.found", "risk", { origin: "backfill", session_id: o.session_id, position: g.position, reason: g.reason }, now());
    newGaps++;
  }
  return { added, gaps: gaps.length };
}
