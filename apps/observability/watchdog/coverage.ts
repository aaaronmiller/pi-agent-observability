/**
 * Coverage (REQ-021): which machine and harness pairs are expected, when each last sent an event, and
 * whether it is still arriving. A pair is `not_arriving` when nothing came for the stale age. The
 * expected pairs are the `expected_pairs` setting; unset, every pair that has sent an event (provisional, H-20).
 */
import type { EventStore } from "../db.js";

export type CoverageEntry = {
  machine_id: string; harness: string; expected: boolean; last_arrival_at: string | null; arrival_state: "arriving" | "not_arriving";
};

export function coverageEntries(store: EventStore, nowMs: number, staleSeconds: number, expectedPairs: [string, string][] | null): CoverageEntry[] {
  const rows = store.db.query("SELECT machine_id, harness, MAX(received_at) AS last_arrival_at FROM events WHERE harness IS NOT NULL GROUP BY machine_id, harness").all() as { machine_id: string; harness: string; last_arrival_at: string }[];
  const seen = new Map(rows.map((r) => [`${r.machine_id}\u0000${r.harness}`, r.last_arrival_at]));
  const expected = new Set((expectedPairs ?? rows.map((r) => [r.machine_id, r.harness] as [string, string])).map(([m, h]) => `${m}\u0000${h}`));
  const keys = new Set([...seen.keys(), ...expected]);
  return [...keys].sort().map((k) => {
    const [machine_id, harness] = k.split("\u0000");
    const last = seen.get(k) ?? null;
    return {
      machine_id, harness, expected: expected.has(k), last_arrival_at: last,
      arrival_state: last !== null && nowMs - Date.parse(last) <= staleSeconds * 1000 ? "arriving" : "not_arriving",
    };
  });
}
