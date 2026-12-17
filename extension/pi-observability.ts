import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as crypto from "node:crypto";
import { tokensPerSecond } from "../adapters/shared/speed.ts";
import * as path from "node:path";
import { SeqSource } from "../adapters/shared/producer-state.ts";
import { machineIdOrUnavailable } from "../adapters/shared/machine-id.ts";
import { toEnvelopeForm, sessionClassOf } from "../adapters/shared/envelope-form.ts";
import { readFileNoFollow } from "../adapters/shared/safe-fs.ts";
import { envFromFile } from "../adapters/shared/env-file.ts";
import { loopbackIntake } from "../adapters/shared/loopback.ts";
import { redactValue, redactText } from "../adapters/shared/redact.ts";
import { CaptureBuffer } from "../adapters/shared/buffer.ts";
import { judgeAnswer } from "../adapters/shared/obs-client.ts";
import { defaultProducerState } from "../adapters/shared/producer-state.ts";
import {
  truncateToBytes,
  MAX_TEXT_FIELD,
  MAX_ARGS_BYTES,
  MAX_RESULT_BYTES,
  type ObsEventEnvelope,
  type SessionStartPayload,
  type SessionShutdownPayload,
  type AgentStartPayload,
  type AgentEndPayload,
  type TurnStartPayload,
  type TurnEndPayload,
  type UserMessagePayload,
  type AssistantMessagePayload,
  type ToolCallPayload,
  type ToolResultPayload,
  type ModelChangePayload,
  type ThinkingPayload,
  type UsageSummary,
  type CompactionPayload,
  type BranchNavPayload,
} from "../shared/types.ts";

// ━━ Module-scope state ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
let seqSource: SeqSource | null = null;
/**
 * The producer name of this process (review 4, finding 7). Every pi process used to send as "pi-extension", so the store saw one stream
 * whose events it ordered by epoch, which puts a whole process before another that ran at the same time. Now each process is its own
 * producer; its events are in the order of its sequence numbers, and the server places producers against each other by event time.
 * The saved sequence counter and the capture buffer file stay shared under "pi-extension", so numbers stay unique and nothing is stranded.
 */
export const PROCESS_PRODUCER = `pi-extension-${crypto.randomBytes(4).toString("hex")}`;
const nextSeq = (): number => (seqSource ??= new SeqSource("pi-extension")).next();

// ━━ Helper functions ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function loadEnv(cwd: string) {
  const envPaths = [
    path.join(cwd, ".env"),
    path.join(cwd, ".env.local"),
  ];
  for (const envPath of envPaths) {
    {
      try {
        const content = readFileNoFollow(envPath);
        if (content === null) continue;
        for (const [key, val] of envFromFile(content)) {
          // Don't overwrite vars already set by the shell (avoid stale-.env footgun)
          if (process.env[key] === undefined) process.env[key] = val;
        }
      } catch {
        // ignore errors reading env files
      }
    }
  }
}

// Lightweight reachability check against the obs server's unauthenticated
// /health endpoint. Short timeout so a dead server never stalls agent boot.
async function probeServer(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/health`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function truncateArgs(args: Record<string, any>): { args: Record<string, any>; truncated: boolean } {
  let truncated = false;
  let copy: Record<string, any>;
  try {
    copy = JSON.parse(JSON.stringify(args));
  } catch {
    return { args, truncated: false };
  }

  function walk(obj: any) {
    if (!obj || typeof obj !== "object") return;
    for (const key of Object.keys(obj)) {
      if (typeof obj[key] === "string") {
        const res = truncateToBytes(obj[key], MAX_ARGS_BYTES);
        if (res.truncated) {
          obj[key] = res.text;
          truncated = true;
        }
      } else if (typeof obj[key] === "object") {
        walk(obj[key]);
      }
    }
  }

  walk(copy);
  return { args: copy, truncated };
}

function extractUserMessage(content: any): { text: string; images_count: number } {
  if (typeof content === "string") {
    return { text: content, images_count: 0 };
  }
  let text = "";
  let images_count = 0;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && block.type === "text") {
        text += (block.text || "") + "\n";
      } else if (block && block.type === "image") {
        images_count++;
      }
    }
  }
  return { text: text.trim(), images_count };
}

function createEventEnvelope<T>(
  type: string,
  payload: T,
  sessionInfo: {
    sessionId: string;
    sessionFile?: string;
    cwd: string;
    agentName?: string;
    pool: string;
    tags: string[];
    provider?: string;
    model?: string;
  }
): ObsEventEnvelope<T> {
  const seq = nextSeq();
  return {
    event_id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    type: type as any,
    session_id: sessionInfo.sessionId,
    session_file: sessionInfo.sessionFile,
    cwd: sessionInfo.cwd,
    agent_name: sessionInfo.agentName,
    pool: sessionInfo.pool,
    tags: sessionInfo.tags,
    provider: sessionInfo.provider,
    model: sessionInfo.model,
    payload: redactValue(payload) as T,
    seq,
    producer_id: PROCESS_PRODUCER,
    producer_epoch: seqSource?.epoch,
    machine_id: machineIdOrUnavailable(),
  } as ObsEventEnvelope<T>;
}

// ━━ Event Queue Manager ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

class EventQueue {
  private buffer: CaptureBuffer;
  private flushTimer: NodeJS.Timeout | null = null;
  private backoffMs = 250;
  private maxBackoffMs = 5000;
  private isFlushing = false;
  private consecutiveFailures = 0;
  private getNextSeq: () => number;
  // How many captures wait in the buffer, kept in memory so an emit never rereads the file. It is exact after every
  // flush (the flush counts the file, off the emit path) and a close estimate between flushes.
  private pending = 0;
  // After this many failures in a row the queue stops trying until the circuit time has passed.
  private circuitOpenUntil = 0;
  private readonly sendTimeoutMs = positiveMs(process.env.OBS_SEND_TIMEOUT_MS, 5000);
  private readonly circuitMs = positiveMs(process.env.OBS_CIRCUIT_MS, 30_000);
  private static readonly CIRCUIT_AFTER = 3;

  constructor(
    private serverUrl: string,
    private token: string,
    private pi: ExtensionAPI,
    private onPostFailed: (err: any) => void,
    getNextSeq: () => number
  ) {
    this.getNextSeq = getNextSeq;
    const limit = Number(process.env.OBS_CAPTURE_BUFFER_SIZE) || 50 * 1024 * 1024;
    this.buffer = new CaptureBuffer(path.join(defaultProducerState().dir, "capture-buffer"), "pi-extension", {
      limitBytes: limit, machineId: machineIdOrUnavailable(),
      lossEvent: (l) => ({
        envelope_version: "1", producer_id: PROCESS_PRODUCER, producer_epoch: seqSource?.epoch ?? 0, seq: this.getNextSeq(), source: "pi",
        machine_id: l.machine_id, session_id: l.session_id || undefined, occurred_at: l.recorded_at, kind: "risk", name: "capture.loss", payload: { ...l },
      }),
    });
    try { this.pending = this.buffer.count(); } catch { this.pending = 0; } // once, at start
  }

  public push(event: any) {
    // Written to the capture buffer (an owner-only file) and never waits on the store; a full buffer
    // drops its oldest captures and records each loss (REQ-146). Nothing here reads the buffer back or waits on the network.
    // Nothing that goes wrong here may reach the host agent: a busy lock, a full disk or a refused file is logged and the event is not captured.
    try {
      this.buffer.append(toEnvelopeForm({ ...event, session_class: event.session_class ?? sessionClassOf(undefined) }, "pi"));
      this.pending++;
    } catch (err) {
      try { this.onPostFailed(err); } catch { /* the log is best effort */ }
    }
    try { this.scheduleFlush(this.pending >= 50 ? 0 : undefined); } catch { /* a timer that cannot be set is not an error of the host */ }
  }

  private circuitOpen(): boolean { return Date.now() < this.circuitOpenUntil; }

  private scheduleFlush(delayMs?: number) {
    if (this.flushTimer) return;
    let wait = delayMs ?? this.backoffMs;
    if (this.circuitOpen()) wait = Math.max(wait, this.circuitOpenUntil - Date.now());
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, wait);
    (this.flushTimer as any).unref?.();
  }

  /** Sends one batch, never throws. `force` ignores an open circuit (the last try at shutdown). */
  public async flush(force = false) {
    if (this.isFlushing) return;
    // A bounded piece of the buffer's upkeep (dropping the oldest records at the limit, swapping in a smaller file) runs here, off the emit path.
    try { this.buffer.maintain(10); } catch (err) { try { this.onPostFailed(err); } catch { /* best effort */ } }
    if (!force && this.circuitOpen()) { this.scheduleFlush(); return; }
    this.isFlushing = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.sendTimeoutMs);
    let batch: Record<string, any>[] = [];
    try {
      batch = this.buffer.peek(50);
      if (batch.length === 0) { this.pending = 0; return; }
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.token) {
        headers["Authorization"] = `Bearer ${this.token}`;
      }

      const response = await fetch(`${this.serverUrl}/events`, {
        method: "POST",
        headers,
        body: JSON.stringify(batch),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`HTTP error ${response.status}: ${response.statusText}`);
      }

      // A 200 is not a receipt (2026-12-17): only the events the store's answer accounts for leave the buffer, as in the adapters' client.
      const verdict = judgeAnswer(batch, await response.text());
      if (verdict.taken.length === 0) throw new Error(verdict.note);
      this.buffer.ack(verdict.taken);
      this.pending = Math.max(0, this.pending - verdict.taken.length);
      this.consecutiveFailures = 0;
      this.backoffMs = 250;
      this.circuitOpenUntil = 0;
    } catch (err) {
      this.consecutiveFailures++;
      try { this.onPostFailed(controller.signal.aborted ? new Error("send timed out") : err); } catch { /* the log is best effort */ }
      this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
      if (this.consecutiveFailures >= EventQueue.CIRCUIT_AFTER) this.circuitOpenUntil = Date.now() + this.circuitMs;
    } finally {
      clearTimeout(timer);
      this.isFlushing = false;
      if (this.pending > 0) this.scheduleFlush();
    }
  }

  public async stop() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pending > 0) {
      await this.flush(true);
    }
  }
}

function positiveMs(raw: string | undefined, dflt: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

// ━━ Default Export (Extension Entry) ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

export default function (pi: ExtensionAPI) {
  // ━━ CLI flag registrations ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.registerFlag("obs-server-url", {
    description: "Pi observability server URL (overrides env OBS_SERVER_URL)",
    type: "string",
    default: undefined,
  });
  pi.registerFlag("obs-token", {
    description: "Bearer token for the observability server (visible in the process list; prefer env OBS_AUTH_TOKEN)",
    type: "string",
    default: undefined,
  });
  pi.registerFlag("o-pool", {
    description: "Logical pool name (overrides env OBS_POOL)",
    type: "string",
    default: undefined,
  });
  pi.registerFlag("o-tag", {
    description: "Observation tags (comma-separated or repeated)",
    type: "string",
    default: undefined,
  });
  pi.registerFlag("o-name", {
    description: "Friendly name for the agent (overrides env OBS_NAME)",
    type: "string",
    default: undefined,
  });
  pi.registerFlag("obs-disable", {
    description: "Disable pi observability extension entirely (overrides env OBS_DISABLE)",
    type: "boolean",
    default: false,
  });

  const isDisabled = pi.getFlag("obs-disable") === true || process.env.OBS_DISABLE === "true";
  if (isDisabled) {
    return;
  }

  let queue: EventQueue | null = null;
  let sessionInfo: {
    sessionId: string;
    sessionFile?: string;
    cwd: string;
    agentName?: string;
    pool: string;
    tags: string[];
    provider?: string;
    model?: string;
  } | null = null;

  let activeTurnIndex = 0;
  const turnStartTimes = new Map<number, number>();
  // turnIndex → ts of first text/thinking delta (per-turn TTFT marker).
  // Cleared alongside turnStartTimes at message_end.
  const firstTokenTimes = new Map<number, number>();

  function logObs(message: string, extra?: any) {
    try {
      pi.appendEntry("obs-log", redactValue({ message, timestamp: new Date().toISOString(), ...extra }));
    } catch {
      // ignore
    }
  }

  // ━━ session_start ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.on("session_start", async (event, ctx) => {
    // 1. Load env files from CWD
    loadEnv(ctx.cwd);

    // 2. Resolve parameters
    const wanted = (pi.getFlag("obs-server-url") as string) || process.env.OBS_SERVER_URL || "http://127.0.0.1:43190";
    const target = loopbackIntake(wanted);
    if (!target.ok) {
      // Nothing is sent anywhere but this machine's own intake, and no address is echoed (it may hold a credential).
      try { ctx.ui?.notify?.(`pi-observability: refusing the configured intake address (${target.reason}); nothing is sent.`, "warning"); } catch { /* no UI */ }
      logObs("intake_refused", { reason: target.reason });
      return;
    }
    const serverUrl = target.url;
    const flagToken = pi.getFlag("obs-token") as string | undefined;
    if (flagToken) {
      // A command-line argument is visible to every user of the machine (process list). The flag still works; the warning names the safer route and never repeats the value.
      try { ctx.ui?.notify?.("pi-observability: --obs-token puts the token in the process list where other users can read it; set OBS_AUTH_TOKEN in the environment instead.", "warning"); } catch { /* no UI */ }
    }
    const token = flagToken || process.env.OBS_AUTH_TOKEN || "";
    const pool = (pi.getFlag("o-pool") as string) || process.env.OBS_POOL || "default";
    const name = (pi.getFlag("o-name") as string) || process.env.OBS_NAME || undefined;

    // Parse tags
    const rawTag = pi.getFlag("o-tag");
    let tags: string[] = [];
    if (rawTag) {
      if (Array.isArray(rawTag)) {
        tags = rawTag.map(t => String(t).trim()).filter(Boolean);
      } else if (typeof rawTag === "string") {
        tags = rawTag.split(",").map(t => t.trim()).filter(Boolean);
      }
    } else if (process.env.OBS_TAG || process.env.OBS_TAGS) {
      // OBS_TAGS is the name the Claude Code and Codex adapters read; accept both.
      tags = (process.env.OBS_TAG || process.env.OBS_TAGS || "").split(",").map(t => t.trim()).filter(Boolean);
    }

    // 3. Reset seq counter
    seqSource = new SeqSource("pi-extension"); // a new start: the epoch rises, the sequence continues

    // 4. Initialize Queue Manager
    queue = new EventQueue(
      serverUrl,
      token,
      pi,
      (err) => {
        logObs("post_failed", { error: redactText(err?.message || String(err)) });
      },
      () => nextSeq()
    );

    if (!token) {
      // Loud, single-line warning. Server will 401 every POST otherwise.
      try {
        ctx.ui?.notify?.(
          `📡 pi-observability: no auth token — set OBS_AUTH_TOKEN env or --obs-token to match the server.`,
          "warning",
        );
      } catch { /* hasUI may be false */ }
      logObs("no_token_configured", { server_url: serverUrl });
    }

    // 4b. Simple connectivity check — tell the operator whether the obs server
    // is reachable. Fire-and-forget with a short timeout so boot never blocks.
    void (async () => {
      const connected = await probeServer(serverUrl);
      try {
        if (connected) {
          ctx.ui?.notify?.(`📡 pi-observability: connected to ${serverUrl}`, "info");
        } else {
          ctx.ui?.notify?.(
            `📡 pi-observability: NOT connected to ${serverUrl}. If that's intentional, ignore this — otherwise start the server with \`just obs\`.`,
            "warning",
          );
        }
      } catch { /* hasUI may be false */ }
      logObs(connected ? "server_connected" : "server_unreachable", { server_url: serverUrl });
    })();

    // 5. Initialize session info
    sessionInfo = {
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      cwd: ctx.cwd,
      agentName: name,
      pool,
      tags,
      provider: ctx.model?.provider,
      model: ctx.model?.id,
    };

    // 6. Log boot
    logObs("obs boot", { serverUrl, pool, tags, agentName: name });

    // 7. Emit session_start event
    const startPayload: SessionStartPayload = {
      reason: event.reason,
      pi_version: (pi as any).version || undefined,
      previous_session_file: event.previousSessionFile,
    };
    queue.push(createEventEnvelope("session_start", startPayload, sessionInfo));
  });

  // ━━ before_agent_start (agent_start) ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // No start record: the system prompt, context files and skills are not sent, nor are digests of them
  // (REQ-027, research R-13). The start view reads the Harness startup receipt instead.
  pi.on("before_agent_start", async (event, _ctx) => {
    if (!queue || !sessionInfo) return;
    const payload: AgentStartPayload = {
      prompt: event.prompt ?? "",
      images_count: event.images ? event.images.length : 0,
      session_id: sessionInfo.sessionId,
      session_file: sessionInfo.sessionFile,
    };
    queue.push(createEventEnvelope("agent_start", payload, sessionInfo));
  });

  // ━━ agent_end ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.on("agent_end", async (event, _ctx) => {
    if (!queue || !sessionInfo) return;
    const payload: AgentEndPayload = {
      message_count: event.messages ? event.messages.length : 0,
    };
    queue.push(createEventEnvelope("agent_end", payload, sessionInfo));
  });

  // ━━ turn_start ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.on("turn_start", async (event, _ctx) => {
    if (!queue || !sessionInfo) return;
    activeTurnIndex = event.turnIndex;
    turnStartTimes.set(event.turnIndex, Date.now());
    const payload: TurnStartPayload = {
      turn_index: event.turnIndex,
    };
    queue.push(createEventEnvelope("turn_start", payload, sessionInfo));
  });

  // ━━ turn_end ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.on("turn_end", async (event, _ctx) => {
    if (!queue || !sessionInfo) return;
    let usage: UsageSummary | undefined = undefined;
    if (event.message?.usage) {
      const u = event.message.usage;
      usage = {
        input: u.input ?? 0,
        output: u.output ?? 0,
        cache_read: u.cacheRead ?? 0,
        cache_write: u.cacheWrite ?? 0,
        total_tokens: u.totalTokens ?? 0,
        cost_total: u.cost?.total ?? 0,
      };
    }
    const payload: TurnEndPayload = {
      turn_index: event.turnIndex,
      usage,
    };
    queue.push(createEventEnvelope("turn_end", payload, sessionInfo));
  });

  // ━━ message_start (user_message) ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.on("message_start", async (event, _ctx) => {
    if (!queue || !sessionInfo) return;
    if (event.message?.role !== "user") return;

    const { text, images_count } = extractUserMessage(event.message.content);
    const payload: UserMessagePayload = {
      text: truncateToBytes(text, MAX_TEXT_FIELD).text,
      images_count,
    };
    queue.push(createEventEnvelope("user_message", payload, sessionInfo));
  });

  // First-token timing for TTFT — we watch streaming deltas only to record
  // the first-token timestamp, not to emit per-delta observability events.
  // Either text or thinking counts as "first token on the wire". Using
  // activeTurnIndex (set in turn_start) since event.turnIndex isn't
  // guaranteed on message_update payloads (obv-flash review note).
  pi.on("message_update", async (event: any, _ctx) => {
    if (firstTokenTimes.has(activeTurnIndex)) return;
    const d = event?.assistantMessageEvent;
    if (d?.type === "text_delta" || d?.type === "thinking_delta") {
      firstTokenTimes.set(activeTurnIndex, Date.now());
    }
  });

  // ━━ message_end (assistant_message & thinking) ━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.on("message_end", async (event, _ctx) => {
    if (!queue || !sessionInfo) return;
    if (event.message?.role !== "assistant") return;

    let text = "";
    let thinking = "";
    const tool_call_ids: string[] = [];

    if (Array.isArray(event.message.content)) {
      for (const block of event.message.content) {
        if (block.type === "text") {
          text += (block.text || "") + "\n";
        } else if (block.type === "thinking") {
          thinking += (block.thinking || block.text || "") + "\n";
        } else if (block.type === "toolCall") {
          if (block.id) {
            tool_call_ids.push(block.id);
          }
        }
      }
    } else if (typeof event.message.content === "string") {
      text = event.message.content;
    }

    text = truncateToBytes(text.trim(), MAX_TEXT_FIELD).text;
    thinking = truncateToBytes(thinking.trim(), MAX_TEXT_FIELD).text;

    let usage: UsageSummary = {
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      total_tokens: 0,
      cost_total: 0,
    };
    if (event.message.usage) {
      const u = event.message.usage;
      usage = {
        input: u.input ?? 0,
        output: u.output ?? 0,
        cache_read: u.cacheRead ?? 0,
        cache_write: u.cacheWrite ?? 0,
        total_tokens: u.totalTokens ?? 0,
        cost_total: u.cost?.total ?? 0,
      };
    }

    const startTs = turnStartTimes.get(activeTurnIndex);
    const firstTs = firstTokenTimes.get(activeTurnIndex);
    const endTs   = Date.now();
    const latency_ms    = startTs ? endTs - startTs : undefined;
    const prefill_ms    = startTs && firstTs ? firstTs - startTs : undefined;
    const generation_ms = firstTs ? endTs - firstTs : undefined;
    // Floor at 50 ms: below that the streaming window is too small to measure
    // a rate (batched deltas produce e.g. 4 ms → 18000 TPS, pure measurement
    // noise). 50 ms × 2000 TPS ceiling = 100 tokens, which is still well above
    // any realistic single-batch arrival, so the floor only drops noise.
    const output_tps    = generation_ms && generation_ms >= 50 && usage.output > 0
      ? Math.round((usage.output / generation_ms) * 1000)
      : undefined;
    // Memory hygiene (obv-flash v3 nit, bundled here): clean both Maps so they
    // don't accumulate one entry per turn over the life of the session.
    turnStartTimes.delete(activeTurnIndex);
    firstTokenTimes.delete(activeTurnIndex);

    const payload: AssistantMessagePayload = {
      text,
      thinking,
      tool_call_ids,
      stop_reason: event.message.stopReason || "stop",
      usage,
      error_message: event.message.errorMessage,
      latency_ms,
      prefill_ms,
      generation_ms,
      output_tps,
      tokens_per_second: tokensPerSecond(usage.output, generation_ms, new Date(endTs).toISOString(), sessionInfo.sessionId),
      turn_index: activeTurnIndex,
    };

    queue.push(createEventEnvelope("assistant_message", payload, sessionInfo));

    if (thinking) {
      const thinkingPayload: ThinkingPayload = {
        text: thinking,
      };
      queue.push(createEventEnvelope("thinking", thinkingPayload, sessionInfo));
    }
  });

  // ━━ tool_call (do NOT block) ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.on("tool_call", async (event, _ctx) => {
    if (!queue || !sessionInfo) return;
    const { args, truncated } = truncateArgs(event.input || {});
    const payload: ToolCallPayload = {
      tool_call_id: event.toolCallId,
      tool_name: event.toolName,
      args,
      args_truncated: truncated,
    };
    queue.push(createEventEnvelope("tool_call", payload, sessionInfo));
  });

  // ━━ tool_result (do NOT modify) ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.on("tool_result", async (event, _ctx) => {
    if (!queue || !sessionInfo) return;
    let content_text = "";
    if (Array.isArray(event.content)) {
      for (const block of event.content) {
        if (block.type === "text") {
          content_text += (block.text || "") + "\n";
        }
      }
    } else if (typeof event.content === "string") {
      content_text = event.content;
    }

    const tr = truncateToBytes(content_text.trim(), MAX_RESULT_BYTES);

    let details_summary: Record<string, any> | undefined = undefined;
    if (event.details && typeof event.details === "object") {
      details_summary = {};
      if ("exitCode" in event.details) details_summary.exit_code = event.details.exitCode;
      if ("exit_code" in event.details) details_summary.exit_code = event.details.exit_code;
      if ("cancelled" in event.details) details_summary.cancelled = event.details.cancelled;
      if ("truncated" in event.details) details_summary.truncated = event.details.truncated;
    }

    const payload: ToolResultPayload = {
      tool_call_id: event.toolCallId,
      tool_name: event.toolName,
      content_text: tr.text,
      content_truncated: tr.truncated,
      is_error: event.isError === true,
      details_summary,
    };
    queue.push(createEventEnvelope("tool_result", payload, sessionInfo));
  });

  // ━━ model_select ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.on("model_select", async (event, _ctx) => {
    if (!queue || !sessionInfo) return;

    sessionInfo.provider = event.model.provider;
    sessionInfo.model = event.model.id;

    const payload: ModelChangePayload = {
      provider: event.model.provider,
      model: event.model.id,
      previous_provider: event.previousModel?.provider,
      previous_model: event.previousModel?.id,
      source: event.source ?? "set",
    };
    queue.push(createEventEnvelope("model_change", payload, sessionInfo));
  });

  // ━━ session_compact ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.on("session_compact", async (event, _ctx) => {
    if (!queue || !sessionInfo) return;
    const ce = event.compactionEntry;
    const payload: CompactionPayload = {
      reason: event.fromExtension ? "manual" : "auto",
      tokens_before: ce?.tokensBefore ?? 0,
      first_kept_entry_id: ce?.firstKeptEntryId ?? "",
      summary_preview: truncateToBytes(ce?.summary ?? "", 2000).text,
    };
    queue.push(createEventEnvelope("compaction", payload, sessionInfo));
  });

  // ━━ session_tree ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.on("session_tree", async (event, _ctx) => {
    if (!queue || !sessionInfo) return;
    const se = event.summaryEntry;
    const payload: BranchNavPayload = {
      from_id: event.oldLeafId ?? "",
      to_id:   event.newLeafId ?? "",
      has_summary: !!se,
      summary_preview: se ? truncateToBytes(se.summary ?? "", 2000).text : undefined,
    };
    queue.push(createEventEnvelope("branch_nav", payload, sessionInfo));
  });

  // ━━ session_shutdown ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  pi.on("session_shutdown", async (event, _ctx) => {
    if (!queue || !sessionInfo) return;

    const shutdownPayload: SessionShutdownPayload = {
      reason: event.reason,
    };
    queue.push(createEventEnvelope("session_shutdown", shutdownPayload, sessionInfo));

    await queue.stop();
  });
}
