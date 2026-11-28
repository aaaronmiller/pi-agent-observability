/**
 * Shared observability client for non-Pi agent adapters.
 *
 * Each adapter (Claude Code, Codex CLI, Hermes) reads event JSON from stdin,
 * normalizes it to ObsEventEnvelope format, then POSTs to the observability
 * server via this client.
 *
 * Usage:
 *   cat payload.json | bun run adapters/claude-code.ts
 *
 * The server URL and auth token are read from environment variables:
 *   OBS_SERVER_URL   (default: http://127.0.0.1:43190)
 *   OBS_AUTH_TOKEN   (required for a server that checks access; no default)
 */

import { producerName, SeqSource } from "./producer-state.ts";
import { machineIdOrUnavailable } from "./machine-id.ts";
import { redactValue } from "./redact.ts";
import { toEnvelopeForm, type SessionClass } from "./envelope-form.ts";
import { CaptureBuffer, type CaptureLoss } from "./buffer.ts";
import { defaultProducerState } from "./producer-state.ts";
import { join } from "node:path";
import { loopbackIntake } from "./loopback.ts";

const OBS_SERVER = process.env.OBS_SERVER_URL ?? "http://127.0.0.1:43190";
const OBS_TOKEN = process.env.OBS_AUTH_TOKEN ?? "";

// ─── Event envelope types (subset of shared/types.ts) ──────────────────────

export type ObsEventType =
  | "session_start" | "session_shutdown"
  | "agent_start" | "agent_end"
  | "turn_start" | "turn_end"
  | "user_message" | "assistant_message"
  | "tool_call" | "tool_result"
  | "model_change" | "thinking"
  | "error" | "custom"
  | "compaction" | "branch_nav";

export interface ObsEventEnvelope<P = unknown> {
  event_id: string;
  ts: string;
  type: ObsEventType;
  session_id: string;
  session_file?: string;
  cwd: string;
  agent_name?: string;
  pool: string;
  tags: string[];
  provider?: string;
  model?: string;
  payload: P;
  seq: number;
  producer_id?: string;
  producer_epoch?: number;
  machine_id?: string;
  session_class?: SessionClass;
}

export interface UsageSummary {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  total_tokens: number;
  cost_total: number;
}

// ─── Payload shapes ─────────────────────────────────────────────────────────

export interface SessionStartPayload {
  reason: "startup" | "reload" | "new" | "resume" | "fork";
  agent_version?: string;
}

export interface SessionShutdownPayload {
  reason: "quit" | "reload" | "new" | "resume" | "fork";
}

export interface AgentStartPayload {
  prompt: string;
  images_count: number;
}

export interface AgentEndPayload {
  message_count: number;
}

export interface TurnStartPayload {
  turn_index: number;
}

export interface TurnEndPayload {
  turn_index: number;
  usage?: UsageSummary;
}

export interface UserMessagePayload {
  text: string;
  images_count: number;
}

export interface AssistantMessagePayload {
  text: string;
  thinking?: string;
  tool_call_ids: string[];
  stop_reason: string;
  usage: UsageSummary;
  error_message?: string;
  latency_ms?: number;
  turn_index?: number;
}

export interface ToolCallPayload {
  tool_call_id: string;
  tool_name: string;
  args: Record<string, unknown>;
  args_truncated: boolean;
}

export interface ToolResultPayload {
  tool_call_id: string;
  tool_name: string;
  content_text: string;
  content_truncated: boolean;
  is_error: boolean;
  details_summary?: Record<string, unknown>;
}

export interface ErrorPayload {
  message: string;
  where: string;
}

export interface CustomPayload {
  custom_type: string;
  data: unknown;
}

// ─── Stateful session tracker ──────────────────────────────────────────────

export interface SessionInfo {
  session_id: string;
  cwd: string;
  agent_name?: string;
  pool: string;
  tags: string[];
  provider?: string;
  model?: string;
  /** What the harness input states about how the session started; unstated is "unavailable". */
  session_class?: SessionClass;
}

/**
 * Manages a sequence counter per session ID and provides helpers
 * for constructing and sending events.
 */
export class ObsClient {
  private seqCounters = new Map<string, number>();
  private readonly buffer: CaptureBuffer;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 250;
  private readonly maxBackoffMs = 5000;
  private consecutiveFailures = 0;
  private isFlushing = false;
  /** Emits of this process not yet followed by a send: it picks the send delay without reading the buffer. */
  private emittedSinceFlush = 0;
  private readonly seqSource: SeqSource;
  private readonly machineId = machineIdOrUnavailable();

  constructor(
    private sessionInfo: SessionInfo,
    private readonly serverUrl: string = OBS_SERVER,
    private readonly token: string = OBS_TOKEN,
    seqSource?: SeqSource,
    bufferDir?: string,
  ) {
    // One start of this producer: the epoch rises, the sequence continues from the saved counter.
    this.seqSource = seqSource ?? new SeqSource(producerName(sessionInfo.pool || "adapter"));
    const limit = Number(process.env.OBS_CAPTURE_BUFFER_SIZE) || 50 * 1024 * 1024;
    this.buffer = new CaptureBuffer(bufferDir ?? join(defaultProducerState().dir, "capture-buffer"), this.seqSource.producerId, {
      limitBytes: limit, machineId: this.machineId, lossEvent: (l) => this.lossEvent(l),
    });
  }

  /** Read-only current seq for the active session. */
  get seq(): number {
    return this.seqCounters.get(this.sessionInfo.session_id) ?? 0;
  }

  /** Build and queue an event. Returns the constructed envelope. */
  emit<P>(type: ObsEventType, payload: P): ObsEventEnvelope<P> {
    const sid = this.sessionInfo.session_id;
    // The sequence comes from the saved producer state: it rises by one per event, is written before the
    // event is buffered, and continues across the short-lived processes of the hook adapters.
    let envelope!: ObsEventEnvelope<P>;
    // Redaction (the costly part) is done before the lock is taken: the lock covers only the sequence number and the append.
    const clean = redactValue(payload) as P;
    // The sequence number is taken and the record appended under one lock, so processes sharing the
    // buffer never skip, repeat or reorder a number.
    this.buffer.appendWith(() => {
      const seq = this.seqSource.next();
      this.seqCounters.set(sid, seq + 1);
      envelope = {
        event_id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        type,
        session_id: sid,
        cwd: this.sessionInfo.cwd,
        agent_name: this.sessionInfo.agent_name,
        pool: this.sessionInfo.pool,
        tags: this.sessionInfo.tags,
        provider: this.sessionInfo.provider,
        model: this.sessionInfo.model,
        payload: clean,
        seq,
        producer_id: this.seqSource.producerId,
        producer_epoch: this.seqSource.epoch,
        machine_id: this.machineId,
        session_class: this.sessionInfo.session_class,
      };
      return this.toWire(envelope as ObsEventEnvelope);
    });
    this.emittedSinceFlush++;
    this.scheduleFlush();
    return envelope;
  }

  /** The one wire form: the versioned envelope of contracts/event-envelope.md. */
  toWire(e: ObsEventEnvelope): Record<string, unknown> {
    return toEnvelopeForm(e as any, this.sessionInfo.pool || "adapter");
  }

  /** A capture loss, as a `risk` event with its own place in the sequence. */
  private lossEvent(l: CaptureLoss): Record<string, unknown> {
    return {
      envelope_version: "1", producer_id: this.seqSource.producerId, producer_epoch: this.seqSource.epoch, seq: this.seqSource.next(),
      source: this.sessionInfo.pool || "adapter", machine_id: l.machine_id, session_id: l.session_id || undefined, occurred_at: l.recorded_at,
      kind: "risk", name: "capture.loss", payload: { ...l },
    };
  }

  /** How many captured events are waiting for the store. */
  buffered(): number { return this.buffer.count(); }

  /** Runs a bounded piece of the buffer's upkeep (dropping the oldest records, swapping in a smaller file); a failure is logged and never stops a send. */
  private upkeep(budgetMs: number): void {
    try { this.buffer.maintain(budgetMs); } catch (err) { console.error("[obs-client] buffer upkeep failed:", (err as Error).message); }
  }

  /** Force-send waiting events now. They leave the buffer only when the store has taken them. */
  async flush(): Promise<void> {
    this.upkeep(10);
    await this.sendOnce(Infinity);
  }

  /** One send of up to 50 waiting events. `stopAt` (a clock time in ms) caps how long the request may take. */
  private async sendOnce(stopAt: number): Promise<"empty" | "ok" | "failed"> {
    if (this.isFlushing) return "failed";
    this.isFlushing = true;
    this.emittedSinceFlush = 0;
    try {
      const batch = this.buffer.peek(50);
      if (batch.length === 0) return "empty";
      const target = loopbackIntake(this.serverUrl);
      if (!target.ok) throw new Error(`intake address refused: ${target.reason}`);
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.token) headers["Authorization"] = `Bearer ${this.token}`;
      // An unreachable host can hold a connect for over a minute; fail fast and let backoff retry. A hook with a deadline gives the request only what is left of it.
      const allowed = Math.max(1, Math.min(5000, stopAt - Date.now()));
      const res = await fetch(`${target.url}/events`, { method: "POST", headers, body: JSON.stringify(batch), signal: AbortSignal.timeout(allowed) });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
      this.buffer.ack(batch);
      this.consecutiveFailures = 0;
      this.backoffMs = 250;
      return "ok";
    } catch (err) {
      this.consecutiveFailures++;
      console.error(`[obs-client] POST failed (attempt ${this.consecutiveFailures}):`, (err as Error).message);
      this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
      return "failed";
    } finally {
      this.isFlushing = false;
    }
  }

  /**
   * Send everything waiting. With a deadline (ms), stop at it so a one-shot hook never hangs on an unreachable store, and give up at
   * the first failed send (the store is down, so a retry inside the deadline would only wait): what is left stays in the buffer for
   * the next adapter run (REQ-146), nothing is dropped. Without a deadline, a failed send is retried after a pause until the store answers.
   */
  async drain(deadlineMs?: number): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const stopAt = deadlineMs === undefined ? Infinity : Date.now() + deadlineMs;
    this.upkeep(deadlineMs === undefined ? 10 : Math.max(1, Math.min(10, Math.floor(deadlineMs / 3))));
    for (;;) {
      if (Date.now() >= stopAt) { console.error("[obs-client] events stay in the buffer: the deadline passed"); return; }
      const r = await this.sendOnce(stopAt);
      if (r === "empty") return;
      if (r === "failed") {
        if (deadlineMs !== undefined) { console.error("[obs-client] events stay in the buffer: server unreachable"); return; }
        await new Promise((res) => setTimeout(res, 200));
      }
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.emittedSinceFlush >= 10 ? 0 : this.backoffMs);
  }
}

/** Minimal UUID v4 generator (no crypto dependency in all runtimes). */
function uuidv4(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // Fallback for environments without crypto.randomUUID
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
  });
}
