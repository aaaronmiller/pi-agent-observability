/**
 * Gateway reader (REQ-004): one `discovery` event per gateway call record, marked as coming from the
 * gateway. The gateway is read through a small interface; the record shape is this project's proposal
 * (contracts/intake-from-projects.md, row one). With the gateway unavailable, nothing is stored, a gap
 * is recorded, and calls show harness-only.
 */
import type { EventStore } from "../db.js";
import { recordOwnEvent } from "../intake.js";
import { ENVELOPE_VERSION } from "../../../shared/envelope.js";
import { machineIdOrUnavailable } from "../../../adapters/shared/machine-id.js";

export type GatewayCallRecord = {
  call_id: string; requested_model?: string; requested_effort?: string; served_model?: string; served_effort?: string;
  provider?: string; status?: string; latency_ms?: number; tokens?: { input?: number; output?: number }; cost?: number; at: string;
};
export type GatewaySource = { read(): GatewayCallRecord[] };

export const GATEWAY_SOURCE = "gateway";
const PRODUCER = "gateway-reader";

export function readGateway(store: EventStore, gateway: GatewaySource, now: () => string = () => new Date().toISOString()): { stored: number; gap: boolean } {
  let records: GatewayCallRecord[];
  try { records = gateway.read(); }
  catch (err) {
    recordOwnEvent(store, "gap.found", "risk", { source: GATEWAY_SOURCE, reason: (err as Error).message.slice(0, 200) }, now());
    return { stored: 0, gap: true };
  }
  const have = new Set(store.allEvents().filter((e) => e.source === GATEWAY_SOURCE && e.name === "gateway.call").map((e) => e.payload.call_id));
  const mine = store.allEvents().filter((e) => e.producer_id === PRODUCER);
  let seq = mine.reduce((m, e) => Math.max(m, e.seq), 0);
  let stored = 0;
  for (const r of records) {
    if (have.has(r.call_id)) continue;
    const res = store.insert({
      envelope_version: ENVELOPE_VERSION, producer_id: PRODUCER, producer_epoch: 1, seq: ++seq, source: GATEWAY_SOURCE,
      machine_id: machineIdOrUnavailable(), occurred_at: r.at, kind: "discovery", name: "gateway.call", payload: { ...r }, rebuilt: false,
    }, now());
    if (res !== "ignored") stored++;
  }
  return { stored, gap: false };
}
