import { registerAdapter } from "../../../adapters/registry";

/** A made-up fifth harness: only a registration and an event, no change anywhere else. */
export function registerFifth() {
  registerAdapter({
    id: "fifth-harness",
    matches: (s) => s.pool.includes("fifth"),
    resumeCommands: (s) => [`fifth resume ${s.sid}`],
  });
  return { type: "session_start", ts: "2026-11-27T10:00:00.000Z", session_id: "session-fifth", payload: { reason: "startup" }, seq: 1, producer_id: "producer-fifth", producer_epoch: 1, machine_id: "machine-a" };
}
