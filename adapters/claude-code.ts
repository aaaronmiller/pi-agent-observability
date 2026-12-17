#!/usr/bin/env bun
/**
 * Claude Code Observability Adapter
 *
 * A hook script that Claude Code invokes for lifecycle events. It reads the hook JSON from stdin,
 * normalizes it to ObsEvent format, appends it to the capture buffer and starts a background drainer that POSTs it to the observability server.
 *
 * Claude Code starts a fresh process for every hook, so nothing is kept in memory between events:
 * each call rebuilds the session from the payload, and model and token usage are read from the tail
 * of the session transcript the payload points at.
 *
 * Install: add this command under each hook point in <home>/.claude/settings.json (adapters/install.sh does it):
 *
 *   "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Notification", "PreCompact", "Stop", "SessionEnd":
 *     [{ "matcher": "", "hooks": [{ "type": "command", "command": "bun run /path/to/adapters/claude-code.ts", "timeout": 5 }] }]
 *
 * Environment:
 *   OBS_SERVER_URL   (default: http://127.0.0.1:43190)
 *   OBS_AUTH_TOKEN   (required; no default)
 *   OBS_POOL         (default: claude-code)
 *   OBS_TAGS         comma-separated tags added to every event (for example a task id: MT-152)
 *   DSCTL_RUN_ID     when set by a delegated run, added as the tag run:<id>
 *
 * The script never blocks Claude Code: every failure is logged to stderr and the exit status is 0.
 */

import { readTailNoFollow } from "./shared/safe-fs";
import { cutAtBoundary } from "./shared/redact";
import { ObsClient, type SessionInfo } from "./shared/obs-client.ts";
import { sessionClassOf } from "./shared/envelope-form.ts";
import { startDrainer } from "./shared/drainer.ts";
import { defaultProducerState } from "./shared/producer-state.ts";
import { join } from "node:path";

const RESULT_TEXT_MAX = 2000;
/**
 * By default a hook sends nothing itself: it appends to the buffer and starts a background drainer (shared/drainer.ts).
 * OBS_HOOK_SEND_DEADLINE_MS (> 0) turns on the older in-hook send with that many milliseconds, for a store on this machine and for tests.
 */
const INLINE_SEND_MS = Number(process.env.OBS_HOOK_SEND_DEADLINE_MS) > 0 ? Number(process.env.OBS_HOOK_SEND_DEADLINE_MS) : 0;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

interface TranscriptTail {
  model?: string;
  usage?: { input: number; output: number; cache_read: number; cache_write: number };
}

async function main() {
  const stdin = await readAllStdin();
  if (!stdin.trim()) return;
  const event = JSON.parse(stdin);

  // Claude Code names the hook in hook_event_name; the other spellings are kept for older callers.
  const hookName = event.hook_event_name || event.hookEventName || process.env.CLAUDE_HOOK_NAME || event.type || "unknown";

  const tail = readTranscriptTail(event.transcript_path);
  const client = new ObsClient(sessionFor(event, tail));

  switch (hookName) {
    case "SessionStart":
      client.emit("session_start", { reason: startReason(event.source), agent_version: event.claude_version || "" });
      break;
    case "UserPromptSubmit": {
      const prompt = typeof event.prompt === "string" ? event.prompt : JSON.stringify(event.prompt ?? "");
      client.emit("turn_start", { turn_index: 0 });
      client.emit("user_message", { text: prompt, images_count: 0 });
      client.emit("agent_start", { prompt, images_count: 0 });
      break;
    }
    case "PreToolUse": {
      const { args, truncated } = truncateArgs(event.tool_input || {});
      client.emit("tool_call", {
        tool_call_id: event.tool_use_id || `tc-${Date.now()}`,
        tool_name: event.tool_name || "",
        args,
        args_truncated: truncated,
      });
      break;
    }
    case "PostToolUse": {
      const { text, truncated } = resultText(event.tool_response);
      client.emit("tool_result", {
        tool_call_id: event.tool_use_id || `tc-${Date.now()}`,
        tool_name: event.tool_name || "",
        content_text: text,
        content_truncated: truncated,
        is_error: isError(event.tool_response),
      });
      break;
    }
    case "PreCompact":
      client.emit("compaction", {
        reason: event.trigger || "auto",
        tokens_before: tail.usage ? tail.usage.input + tail.usage.cache_read + tail.usage.cache_write : 0,
        first_kept_entry_id: "",
        summary_preview: "",
      });
      break;
    case "Stop":
    case "SubagentStop": {
      // Stop is the end of one reply, not the end of the session.
      const u = tail.usage;
      client.emit("turn_end", {
        turn_index: 0,
        usage: {
          input: u?.input ?? 0,
          output: u?.output ?? 0,
          cache_read: u?.cache_read ?? 0,
          cache_write: u?.cache_write ?? 0,
          total_tokens: u ? u.input + u.output + u.cache_read + u.cache_write : 0,
          cost_total: 0,
        },
      });
      client.emit("agent_end", { message_count: 0 });
      break;
    }
    case "SessionEnd":
      client.emit("session_shutdown", { reason: event.reason || "quit" });
      break;
    case "PermissionRequest": {
      // A permission prompt is about to be shown: the session waits on its operator. The wait is over at the next event of the
      // session (the tool starts after an allow; the turn goes on or ends after a deny). Nothing is printed, so the prompt is shown as usual.
      const { args, truncated } = truncateArgs(event.tool_input || {});
      client.emit("permission_request", {
        wait_kind: "permission",
        tool_name: event.tool_name || "",
        ...(event.tool_use_id ? { tool_call_id: event.tool_use_id } : {}),
        permission_mode: event.permission_mode || "",
        suggestions: Array.isArray(event.permission_suggestions) ? event.permission_suggestions.length : 0,
        args,
        args_truncated: truncated,
      });
      break;
    }
    case "Notification": {
      // Claude Code raises a notice when it needs the operator: a permission prompt, a prompt left idle, a question from a tool.
      // Those are waits (kind gate); any other notice (a sign-in that worked, a type this adapter does not know) is kept as a plain event.
      const type = typeof event.notification_type === "string" ? event.notification_type : "";
      const message = typeof event.message === "string" ? cutAtBoundary(event.message, RESULT_TEXT_MAX).text : "";
      const title = typeof event.title === "string" ? event.title.slice(0, 200) : "";
      const wait = waitKindOf(type, message);
      if (wait) client.emit("operator_wait", { wait_kind: wait, notification_type: type || "unstated", title, message });
      else client.emit("custom", { custom_type: "notification", notification_type: type || "unstated", data: { title, message } });
      break;
    }
    default:
      if (!event.tool_name) return;
      const { args, truncated } = truncateArgs(event.tool_input || {});
      client.emit("tool_call", {
        tool_call_id: event.tool_use_id || `tc-${Date.now()}`,
        tool_name: event.tool_name,
        args,
        args_truncated: truncated,
      });
  }

  if (INLINE_SEND_MS > 0) {
    await client.drain(INLINE_SEND_MS); // opt-in, for a store on this machine and for tests of delivery
  } else {
    // The default: append (done above) and leave. A detached drainer sends from the buffer, so a store behind a tunnel gets every event
    // and the hook never waits (the old 30 ms in-hook deadline was shorter than a tunnel round trip, 2026-12-10).
    startDrainer(join(import.meta.dir, "drain.ts"), defaultProducerState().dir);
  }
}

/**
 * Cuts tool arguments down before they are redacted or buffered (review 4, finding 3): each string to ARG_STRING_MAX characters,
 * at most ARG_NODES_MAX values in all, at most ARG_DEPTH_MAX levels deep. A Write of a large file or a pasted blob costs the same as a small call.
 */
const ARG_STRING_MAX = 2000;
const ARG_NODES_MAX = 200;
const ARG_DEPTH_MAX = 6;
export function truncateArgs(input: unknown): { args: Record<string, unknown>; truncated: boolean } {
  let truncated = false;
  let nodes = 0;
  const walk = (v: unknown, depth: number): unknown => {
    if (++nodes > ARG_NODES_MAX) { truncated = true; return undefined; }
    if (typeof v === "string") { if (v.length > ARG_STRING_MAX) { truncated = true; return cutAtBoundary(v, ARG_STRING_MAX).text; } return v; }
    if (v === null || typeof v !== "object") return v;
    if (depth >= ARG_DEPTH_MAX) { truncated = true; return "[nested]"; }
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1)).filter((x) => x !== undefined);
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object)) { const w = walk((v as any)[k], depth + 1); if (w !== undefined) out[k.length > 200 ? k.slice(0, 200) : k] = w; }
    return out;
  };
  const args = walk(input, 0);
  return { args: args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {}, truncated };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function sessionFor(event: any, tail: TranscriptTail): SessionInfo {
  const tags: string[] = [];
  for (const t of (process.env.OBS_TAGS || "").split(",")) if (t.trim()) tags.push(t.trim());
  if (process.env.DSCTL_RUN_ID) tags.push(`run:${process.env.DSCTL_RUN_ID}`);
  if (event.permission_mode) tags.push(`mode:${event.permission_mode}`);
  return {
    session_id: event.session_id || `cc-${Date.now().toString(36)}`,
    cwd: event.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd(),
    agent_name: "claude-code",
    pool: process.env.OBS_POOL || "claude-code",
    session_class: sessionClassOf(event),
    tags,
    provider: "anthropic",
    model: tail.model || (typeof event.model === "string" ? event.model : event.model?.id) || "",
  };
}

/**
 * What a Claude Code notice says the session is waiting for, or null when it is not a wait. Older versions send no
 * notification_type, so the two standard messages are read instead; anything else is not taken for a wait.
 */
export function waitKindOf(type: string, message: string): "permission" | "idle" | "input" | null {
  if (type === "permission_prompt") return "permission";
  if (type === "idle_prompt") return "idle";
  if (type === "elicitation_dialog") return "input";
  if (type) return null;
  if (/needs your permission/i.test(message)) return "permission";
  if (/waiting for your input/i.test(message)) return "idle";
  return null;
}

function startReason(source: string | undefined): string {
  if (source === "resume") return "resume";
  if (source === "clear") return "new";
  if (source === "compact") return "reload";
  return "startup";
}

/** The last assistant entry in the transcript gives the served model and that turn's token usage. */
function readTranscriptTail(path: string | undefined): TranscriptTail {
  if (!path) return {};
  try {
    const tail = readTailNoFollow(path, TRANSCRIPT_TAIL_BYTES); // no link followed, never blocks on a pipe, regular files only, a bounded window
    if (!tail) return {};
    const lines = tail.text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes('"assistant"')) continue;
      try {
        const rec = JSON.parse(line);
        const msg = rec.message;
        if (rec.type !== "assistant" || !msg?.model) continue;
        const u = msg.usage || {};
        return {
          model: msg.model,
          usage: {
            input: u.input_tokens ?? 0,
            output: u.output_tokens ?? 0,
            cache_read: u.cache_read_input_tokens ?? 0,
            cache_write: u.cache_creation_input_tokens ?? 0,
          },
        };
      } catch {
        // the first line of the window is usually cut in half; skip it
      }
    }
  } catch {
    // no transcript yet, or unreadable: report what the payload alone says
  }
  return {};
}

function resultText(response: unknown): { text: string; truncated: boolean } {
  let text = "";
  if (typeof response === "string") text = response;
  else if (response && typeof response === "object") {
    const r = response as Record<string, unknown>;
    text = typeof r.stdout === "string"
      ? r.stdout + (typeof r.stderr === "string" && r.stderr ? `\n${r.stderr}` : "")
      : JSON.stringify(response);
  }
  return text.length > RESULT_TEXT_MAX ? { text: text.slice(0, RESULT_TEXT_MAX), truncated: true } : { text, truncated: false };
}

function isError(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  const r = response as Record<string, unknown>;
  return r.is_error === true || r.isError === true || r.interrupted === true || (typeof r.error === "string" && r.error.length > 0);
}

async function readAllStdin(): Promise<string> {
  try {
    if (process.stdin.isTTY) return "";
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf-8");
  } catch {
    return "";
  }
}

if (import.meta.main) {
  const startedAt = performance.now();
  main()
    .catch((err) => console.error(`[obs-claude-code] ${err?.message ?? err}`))
    .finally(() => {
      // Set OBS_HOOK_TIMING=1 to see how long the hook's own work took (from the start of main to its end, not the runtime's start-up).
      if (process.env.OBS_HOOK_TIMING === "1") console.error(`[obs-claude-code] main took ${(performance.now() - startedAt).toFixed(1)} ms`);
      process.exit(0);
    });
}
