/**
 * The intake answer and its refusals (contracts/event-envelope.md, Intake answer).
 * Every field is hostile until validated. A repeat is ignored, never refused; a malformed or
 * unknown-version event is refused with its source named, and the refusal is itself stored as a
 * `risk` event so the store stays the one record.
 */
import type { EventStore } from "./db.js";
import { ENVELOPE_VERSION, MAX_BATCH, validateEvent, type EnvelopeEvent, type RefusalReason } from "../../shared/envelope.js";
import { sourceAllowed, type SourceEntry } from "./sources.js";
import { ensureGapTables, trackArrival } from "./watchdog/gaps.js";
import { machineIdOrUnavailable } from "../../adapters/shared/machine-id.js";
import { redactText } from "../../adapters/shared/redact.js";

export type IntakeAnswer = {
  accepted: number;
  ignored: number;
  refused: { index: number; source: string; refusal_reason: RefusalReason }[];
};

export type IntakeOptions = {
  now?: () => string;
  /** Applied to every payload before it is stored (research R-06). */
  redact?: (payload: Record<string, unknown>) => Record<string, unknown>;
  /** Called after each stored event, for the live stream. */
  /** The source list setting; empty or absent means every source is accepted. */
  sources?: SourceEntry[];
  onStored?: (e: EnvelopeEvent & { received_at: string }) => void;
};

const TEXT_FIELDS = ["producer_id", "source", "machine_id", "harness", "session_id", "project_id", "task_id", "kind", "name", "semconv_version", "locator"];
const INTAKE_PRODUCER = "events-intake";
const producers = new WeakMap<EventStore, { epoch: number; seq: number }>();

function intakeProducer(store: EventStore): { epoch: number; seq: number } {
  let p = producers.get(store);
  if (!p) {
    const row = store.db.query("SELECT MAX(producer_epoch) AS e FROM events WHERE producer_id = $p").get({ $p: INTAKE_PRODUCER } as any) as any;
    p = { epoch: (row?.e ?? 0) + 1, seq: 0 };
    producers.set(store, p);
  }
  return p;
}

/** The component's own risk or recovery event, stored with the intake as producer. */
export function recordOwnEvent(
  store: EventStore, name: string, kind: "risk" | "recovery" | "discovery", payload: Record<string, unknown>, at: string,
): void {
  const p = intakeProducer(store);
  store.insert({
    envelope_version: ENVELOPE_VERSION, producer_id: INTAKE_PRODUCER, producer_epoch: p.epoch, seq: p.seq++,
    source: INTAKE_PRODUCER, machine_id: machineIdOrUnavailable(), occurred_at: at, kind, name, payload, rebuilt: false,
  }, at);
}

export function ingestBatch(store: EventStore, body: unknown, opts: IntakeOptions = {}): IntakeAnswer {
  if (!Array.isArray(body)) throw new Error("the body must be a list of events");
  if (body.length > MAX_BATCH) throw new Error(`a batch holds at most ${MAX_BATCH} events`);
  const now = opts.now ?? (() => new Date().toISOString());
  const answer: IntakeAnswer = { accepted: 0, ignored: 0, refused: [] };
  // One transaction for the whole batch (2026-12-16): each statement used to commit, and so flush the disk, on its own, which held the
  // store to about 50 events a second and a 20 MB backlog to over ten minutes. The answer is built inside and returned only after the
  // commit, so a receipt still means the events are on disk; a batch that fails is rolled back whole and the sender keeps every event.
  const stored: (EnvelopeEvent & { received_at: string })[] = [];
  const run = () => body.forEach((raw, index) => {
    const at = now();
    const v = validateEvent(raw);
    if (!v.ok) {
      const source = redactText(v.source);
      answer.refused.push({ index, source, refusal_reason: v.refusal_reason });
      store.recordRefusal({ source, refusal_reason: v.refusal_reason, envelope_version: v.envelope_version, received_at: at });
      recordOwnEvent(store, "event.refused", "risk", { source, refusal_reason: v.refusal_reason, envelope_version: v.envelope_version, detail: v.detail }, at);
      return;
    }
    if (!sourceAllowed(opts.sources, v.event.source)) {
      const refusedSource = redactText(v.event.source);
      answer.refused.push({ index, source: refusedSource, refusal_reason: "invalid_event" });
      store.recordRefusal({ source: refusedSource, refusal_reason: "invalid_event", envelope_version: v.event.envelope_version, received_at: at });
      recordOwnEvent(store, "event.refused", "risk", { source: refusedSource, refusal_reason: "invalid_event", envelope_version: v.event.envelope_version, detail: "source is not on the source list" }, at);
      return;
    }
    // Every text field of the envelope is scrubbed, not only the payload: any field may carry a pasted secret.
    const scrubbed: Record<string, unknown> = { ...v.event };
    for (const k of TEXT_FIELDS) if (typeof scrubbed[k] === "string") scrubbed[k] = redactText(scrubbed[k] as string);
    const event = { ...(scrubbed as EnvelopeEvent), payload: opts.redact ? opts.redact(v.event.payload) : v.event.payload };
    const r = store.insert(event, at);
    if (r === "ignored") { answer.ignored++; return; }
    if (r === "reused") {
      const src = redactText(event.source);
      answer.refused.push({ index, source: src, refusal_reason: "reused_sequence" });
      store.recordRefusal({ source: src, refusal_reason: "reused_sequence", envelope_version: event.envelope_version, received_at: at });
      recordOwnEvent(store, "event.refused", "risk", { source: src, refusal_reason: "reused_sequence", envelope_version: event.envelope_version, detail: "a different event arrived under a producer, epoch and sequence already stored" }, at);
      return;
    }
    answer.accepted++;
    trackArrival(store, event.producer_id, event.producer_epoch, event.seq, at);
    if (v.unknownKind) store.countUnknownKind(event.source, event.kind, at);
    stored.push({ ...event, received_at: at });
  });
  // What a failed batch leaves behind outside the transaction is put right here: the gap tables exist before it begins, and the
  // intake's own sequence numbers taken inside it go back with the rows that held them, so the next own event leaves no hole.
  ensureGapTables(store);
  const own = intakeProducer(store);
  const ownSeqBefore = own.seq;
  try { store.db.transaction(run)(); } catch (err) { own.seq = ownSeqBefore; throw err; }
  // The live stream hears of an event only once it is committed.
  if (opts.onStored) for (const e of stored) opts.onStored(e);
  return answer;
}
