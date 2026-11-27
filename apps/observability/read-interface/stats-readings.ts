/** The figures of the session stats route as Readings (REQ-020): a figure nobody reported is unavailable, never 0. */
import { makeReading, type Reading } from "../../../shared/reading.js";

const FIGURES = ["total_tokens", "input_tokens", "output_tokens", "total_cost", "error_count"] as const;

export function sessionStatsReadings(
  session: string, row: Record<string, number | null> | null | undefined, context: { latest_input: number | null; latest_ts: string | null } | null | undefined, at: string,
): Record<string, Reading> {
  const out: Record<string, Reading> = {};
  for (const m of FIGURES) {
    const v = row?.[m];
    out[m] = typeof v === "number"
      ? makeReading({ subject: session, measure: m, value: v, state: "observed", source: "events", observed_at: at })
      : makeReading({ subject: session, measure: m, value: null, state: "unavailable", source: "events", observed_at: at, reason: "no event of this session reported it" });
  }
  const li = context?.latest_input;
  out.latest_input = typeof li === "number"
    ? makeReading({ subject: session, measure: "latest_input", value: li, state: "observed", source: "events", observed_at: context?.latest_ts ?? at })
    : makeReading({ subject: session, measure: "latest_input", value: null, state: "unavailable", source: "events", observed_at: at, reason: "no assistant message reported it" });
  return out;
}
