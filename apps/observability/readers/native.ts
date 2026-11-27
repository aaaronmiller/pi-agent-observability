/**
 * Native reader (REQ-167, research R-15): measurements a harness emits under the OpenTelemetry
 * semantic conventions become envelope events with `semconv_version` set, named by the standard's own
 * measurement names. A source that cannot be read records a gap with its reason, which the coverage
 * answer shows until the source arrives again.
 */
import type { EventStore } from "../db.js";
import { recordOwnEvent } from "../intake.js";
import { ENVELOPE_VERSION } from "../../../shared/envelope.js";
import { machineIdOrUnavailable } from "../../../adapters/shared/machine-id.js";

export type NativeMeasurement = { name: string; value: number; unit?: string; at: string; session_id?: string; attributes?: Record<string, unknown> };
export type NativeSource = { id: string; semconv_version: string; read(): NativeMeasurement[] };

export function readNative(store: EventStore, src: NativeSource, now: () => string = () => new Date().toISOString()): { stored: number; unavailable: boolean } {
  let rows: NativeMeasurement[];
  try { rows = src.read(); }
  catch (err) {
    recordOwnEvent(store, "gap.found", "risk", { source: src.id, reason: (err as Error).message.slice(0, 200) }, now());
    return { stored: 0, unavailable: true };
  }
  const mine = store.allEvents().filter((e) => e.source === src.id);
  const seen = new Set(mine.map((e) => `${e.name}|${e.occurred_at}|${e.session_id ?? ""}|${(e.payload as any).attributes ? JSON.stringify((e.payload as any).attributes) : ""}`));
  let seq = mine.reduce((m, e) => Math.max(m, e.seq), 0);
  let stored = 0;
  for (const m of rows) {
    const k = `${m.name}|${m.at}|${m.session_id ?? ""}|${m.attributes ? JSON.stringify(m.attributes) : ""}`;
    if (seen.has(k)) continue;
    const r = store.insert({
      envelope_version: ENVELOPE_VERSION, producer_id: `reader-${src.id}`, producer_epoch: 1, seq: ++seq, source: src.id,
      machine_id: machineIdOrUnavailable(), session_id: m.session_id, occurred_at: m.at, kind: "discovery", name: m.name,
      semconv_version: src.semconv_version, payload: { value: m.value, unit: m.unit, attributes: m.attributes ?? {} }, rebuilt: false,
    }, now());
    if (r !== "ignored") stored++;
  }
  return { stored, unavailable: false };
}
