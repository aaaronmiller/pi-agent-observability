/** A Reading: every value answered by the read interface carries a state, a source and an observation time. */
import { STATES } from "./envelope.js";

export type State = (typeof STATES)[number];
export type Reading<T = number | string | null> = {
  subject: string;
  measure: string;
  value: T | null;
  state: State;
  source: string;
  observed_at: string;
  last_known_value?: T | null;
  /** When the last known value was observed; set with `stale`, so it is never read as current. */
  last_known_at?: string;
  /** Why a value is unavailable, when the reader knows. */
  reason?: string;
  /** Whether the figure was declared by the agent (status header) or measured by an adapter; absent when unavailable. */
  basis?: "declared" | "measured";
};

/** Figures that are numbers: text under one of these names is never a reading of it. */
const NUMERIC_MEASURE = /(tokens|cost|_count|per_second|latency|_ms|_seconds|latest_input)$/;

export function makeReading<T = number | string | null>(r: Reading<T>): Reading<T> {
  if (!(STATES as readonly string[]).includes(r.state)) throw new Error(`not a state: ${String(r.state).slice(0, 20)}`);
  if (!r.source || !r.observed_at) throw new Error("a reading needs a source and an observation time");
  // A value that redaction removed, or text where the figure is a number, is not an observation of anything.
  if (r.state !== "unavailable" && typeof r.value === "string" && (r.value === "[redacted]" || (NUMERIC_MEASURE.test(r.measure) && r.value !== null))) {
    return { ...r, value: null, state: "unavailable", reason: r.value === "[redacted]" ? "the value was removed by redaction" : "the reported value is not a number" } as Reading<T>;
  }
  // Unavailable is never shown as zero.
  return { ...r, value: r.state === "unavailable" ? null : r.value };
}

export const unavailableReading = (subject: string, measure: string, source: string, observed_at: string): Reading =>
  makeReading({ subject, measure, value: null, state: "unavailable", source, observed_at });

export function ageSeconds(observedAt: string, nowMs: number): number {
  return Math.max(0, Math.round((nowMs - Date.parse(observedAt)) / 1000));
}

export function stale<T>(r: Reading<T>): Reading<T> {
  return { ...r, state: "stale", last_known_value: r.value, last_known_at: r.observed_at };
}

/** A reading older than the stale age is answered stale with its last known value. */
export function applyStaleness<T>(r: Reading<T>, nowMs: number, staleAgeSeconds: number): Reading<T> {
  if (r.state === "unavailable" || r.state === "conflicting" || r.state === "stale") return r;
  return ageSeconds(r.observed_at, nowMs) > staleAgeSeconds ? stale(r) : r;
}

/** A declared and a measured figure that disagree give `conflicting`. */
export function conflicting<T>(declared: Reading<T>, measured: Reading<T>): Reading<T> {
  if (declared.value === measured.value) return measured;
  return { ...measured, state: "conflicting", last_known_value: declared.value };
}
