/**
 * The tool report (REQ-013, research R-17): a query over stored tool-end events, grouped by outcome
 * and failure type, with a per-minute series. A session or period with no calls reports zero: the
 * store was read and holds none.
 */
import type { EventStore } from "../db.js";

export type ToolReport = {
  total: number;
  per_minute: [string, number][];
  failures_by_type: Record<string, number>;
  outcomes: { succeeded: number; failed: number; unknown: number };
};

export function toolReport(store: EventStore, f: { session?: string; from?: string; to?: string } = {}): ToolReport {
  const from = f.from ? Date.parse(f.from) : -Infinity;
  const to = f.to ? Date.parse(f.to) : Infinity;
  const rows = store.allEvents().filter((e) => e.name === "tool.end" && (!f.session || e.session_id === f.session)
    && Date.parse(e.occurred_at) >= from && Date.parse(e.occurred_at) < to);
  const minutes = new Map<string, number>();
  const failures: Record<string, number> = {};
  const outcomes = { succeeded: 0, failed: 0, unknown: 0 };
  for (const e of rows) {
    const m = e.occurred_at.slice(0, 16);
    minutes.set(m, (minutes.get(m) ?? 0) + 1);
    const p = e.payload as any;
    const o: keyof typeof outcomes = p.tool_outcome === "succeeded" || p.tool_outcome === "failed" ? p.tool_outcome : "unknown";
    outcomes[o]++;
    if (o === "failed") { const t = typeof p.failure_type === "string" && p.failure_type ? p.failure_type : "unspecified"; failures[t] = (failures[t] ?? 0) + 1; }
  }
  return { total: rows.length, per_minute: [...minutes].sort(([a], [b]) => a.localeCompare(b)), failures_by_type: failures, outcomes };
}
