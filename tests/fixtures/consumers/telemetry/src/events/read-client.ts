import { normaliseTime } from "../model/time";
import { accepts, type State } from "../model/values";

// The client of the events component's read interface (research R-03, R-12;
// the events component's contracts/read-interface.md is the authority). It
// sits behind one small interface and keeps no copy of what it reads (stack
// constitution VII). Every answer is a reading in the owner's form: `state`,
// `source` and `observed_at`, with the data. The age is not carried; it is
// computed from `observed_at` when a figure is shown (ageSeconds). An answer
// that is not in that form, or an unreachable interface, is `unavailable`,
// never an empty answer read as "nothing happened".
export type ReadAnswer<T> = { state: State; source: string | null; observed_at: string | null; data: T | null };

export type ActivityQuery = { machine_id: string; harness: string; route: string; period_start: string; period_end: string };

export interface EventsRead {
  // The time of the newest event from one machine and harness (REQ-021; the
  // owner's coverage answer, `last_arrival_at`).
  lastArrival(machineId: string, harness: string): Promise<ReadAnswer<{ last_arrival_at: string | null }>>;
  // Call rows joined to a task (the owner's calls answer, for a task).
  taskCalls(taskId: string): Promise<ReadAnswer<{ attempt_ids: string[]; calls: { tokens: number | null }[] }>>;
  // Not offered by the owner today (held, H-12): answered `unavailable`.
  taskOutcomes(taskId: string): Promise<ReadAnswer<{ failures: number; accepted_results: number }>>;
  // Not offered by the owner today (held, H-13): answered `unavailable`.
  activity(q: ActivityQuery): Promise<ReadAnswer<{ exercised: boolean; gateway_evidence: boolean }>>;
}

export const UNAVAILABLE: ReadAnswer<never> = { state: "unavailable", source: null, observed_at: null, data: null };

const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256;

function checked<T>(a: unknown): ReadAnswer<T> {
  const x = a as ReadAnswer<T> | null;
  if (x === null || typeof x !== "object") return UNAVAILABLE;
  if (!accepts("state", x.state)) return UNAVAILABLE;
  if (x.state === "unavailable") return UNAVAILABLE;
  if (!text(x.source)) return UNAVAILABLE;
  const at = normaliseTime(x.observed_at);
  if (at === null) return UNAVAILABLE;
  if (x.data === null || x.data === undefined) return UNAVAILABLE;
  return { state: x.state, source: x.source, observed_at: at, data: x.data };
}

// Age in whole seconds, computed from `observed_at` when a figure is shown;
// null when there is no observation time. Never negative.
export function ageSeconds(a: { observed_at: string | null }, now: Date): number | null {
  if (a.observed_at === null) return null;
  const t = Date.parse(a.observed_at);
  return Number.isNaN(t) ? null : Math.max(0, Math.round((now.getTime() - t) / 1000));
}

export class ReadClient implements EventsRead {
  constructor(private readonly binding: EventsRead) {}

  private async ask<T>(f: () => Promise<ReadAnswer<T>>): Promise<ReadAnswer<T>> {
    try {
      return checked<T>(await f());
    } catch {
      return UNAVAILABLE;
    }
  }

  lastArrival(machineId: string, harness: string) {
    return this.ask(() => this.binding.lastArrival(machineId, harness));
  }
  taskCalls(taskId: string) {
    return this.ask(() => this.binding.taskCalls(taskId));
  }
  taskOutcomes(taskId: string) {
    return this.ask(() => this.binding.taskOutcomes(taskId));
  }
  activity(q: ActivityQuery) {
    return this.ask(() => this.binding.activity(q));
  }
}
