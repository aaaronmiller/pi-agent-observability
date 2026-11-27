import { normaliseTime } from "../model/time";
import type { State } from "../model/values";
import { UNAVAILABLE, type ActivityQuery, type EventsRead, type ReadAnswer } from "./read-client";

// The one adapter between telemetry's questions and the questions the events
// component's read interface offers (its contracts/read-interface.md is the
// authority). Two questions are offered and used: `coverage` (the last arrival
// per machine and harness) and `calls` (call rows for a task). Two questions
// telemetry needs are not offered; they are not invented here and are answered
// `unavailable`, never zero or empty (held rows H-12 and H-13 in tasks.md).
//
// `ask` is the transport (the local service or the command). It is bound when
// the events component publishes its interface (T052); until then there is
// none, and every answer is `unavailable`.
export type Ask = (question: "coverage" | "calls", params: Record<string, string>) => Promise<unknown>;

const obj = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const SOURCE = "events";

function worst(states: State[]): State {
  for (const s of ["conflicting", "stale", "estimated"] as const) if (states.includes(s)) return s;
  return "observed";
}

export class EventsReadAdapter implements EventsRead {
  constructor(private readonly ask: Ask | null) {}

  async lastArrival(machineId: string, harness: string): Promise<ReadAnswer<{ last_arrival_at: string | null }>> {
    if (!this.ask) return UNAVAILABLE;
    const body = await this.ask("coverage", {});
    if (!obj(body) || !Array.isArray(body.entries)) return UNAVAILABLE;
    const entry = body.entries.find((e: unknown) => obj(e) && e.machine_id === machineId && e.harness === harness);
    if (!obj(entry)) return UNAVAILABLE;
    const at = normaliseTime(entry.last_arrival_at);
    // `unavailable` in the owner's answer, or a time that is not one, is not a reading.
    if (at === null) return UNAVAILABLE;
    return { state: "observed", source: SOURCE, observed_at: at, data: { last_arrival_at: at } };
  }

  async taskCalls(taskId: string): Promise<ReadAnswer<{ attempt_ids: string[]; calls: { tokens: number | null }[] }>> {
    if (!this.ask) return UNAVAILABLE;
    const body = await this.ask("calls", { task: taskId });
    if (!obj(body) || !Array.isArray(body.calls) || body.calls.length === 0) return UNAVAILABLE;
    const attempts = new Set<string>();
    const states: State[] = [];
    const times: string[] = [];
    const calls: { tokens: number | null }[] = [];
    for (const row of body.calls) {
      const t = obj(row) ? row.tokens : undefined;
      // A call row whose tokens are not a reading with a state and a time is not usable.
      const at = obj(t) ? normaliseTime(t.observed_at) : null;
      if (!obj(row) || !obj(t) || at === null || typeof t.state !== "string") return UNAVAILABLE;
      if (typeof row.attempt_id === "string" && row.attempt_id.length > 0) attempts.add(row.attempt_id);
      if (t.state === "unavailable") {
        calls.push({ tokens: null });
      } else if (typeof t.value === "number" && Number.isInteger(t.value) && t.value >= 0) {
        calls.push({ tokens: t.value });
        states.push(t.state as State);
      } else return UNAVAILABLE;
      times.push(at);
    }
    const observed = times.sort()[0];
    return { state: states.length > 0 ? worst(states) : "observed", source: SOURCE, observed_at: observed, data: { attempt_ids: [...attempts], calls } };
  }

  // Not offered by the owner (held, H-12).
  async taskOutcomes(_taskId: string): Promise<ReadAnswer<{ failures: number; accepted_results: number }>> {
    return UNAVAILABLE;
  }

  // Not offered by the owner (held, H-13).
  async activity(_q: ActivityQuery): Promise<ReadAnswer<{ exercised: boolean; gateway_evidence: boolean }>> {
    return UNAVAILABLE;
  }
}
