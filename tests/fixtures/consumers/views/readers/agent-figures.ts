// The nine figures of an agent (REQ-048). Each is a Reading; a declared figure that disagrees with the measured one is conflicting.
import type { Envelope } from "./events-stream";
import { makeReading, unavailable, type Reading } from "./reading";

export const FIGURE_NAMES = ["contextWindow", "contextInUse", "compactionLevel", "compactionCount", "tokensUsed", "tokensPerSecond", "providerLatencyMs", "runningTimeMs", "taskSummary"] as const;
export type FigureName = (typeof FIGURE_NAMES)[number];
export const FIGURE_LABELS: Record<FigureName, string> = {
  contextWindow: "context window size", contextInUse: "context in use", compactionLevel: "compaction level", compactionCount: "compaction count",
  tokensUsed: "tokens used", tokensPerSecond: "tokens per second", providerLatencyMs: "provider latency", runningTimeMs: "running time", taskSummary: "task summary",
};
export type HeaderCase = "ok" | "none" | "malformed" | "missing figure" | "no reading";

export interface AgentFigures {
  session: string;
  figures: Record<FigureName, Reading>;
  headerCase: HeaderCase;
  /** true when the declared header could not be used, so figures are the measured ones. */
  measuredOnly: boolean;
}

export function agentFigures(events: Envelope[], session: string, now: number, staleAfterMs: number): AgentFigures {
  const mine = events.filter((e) => e.session === session && e.name === "agent.figures");
  const e = mine.sort((a, b) => b.time - a.time)[0];
  const figures = {} as Record<FigureName, Reading>;
  if (!e) {
    for (const n of FIGURE_NAMES) figures[n] = unavailable(session, n, "events", "no figures have arrived for this agent");
    return { session, figures, headerCase: "no reading", measuredOnly: false };
  }
  const measured = (e.payload?.measured ?? {}) as Record<string, any>;
  const header = String(e.payload?.header ?? "present");
  const headerCase: HeaderCase = header === "present" ? "ok" : (header as HeaderCase);
  const declared = headerCase === "ok" || headerCase === "missing figure" ? ((e.payload?.declared ?? {}) as Record<string, any>) : {};
  for (const n of FIGURE_NAMES) {
    const m = measured[n];
    const d = declared[n];
    const base = { subject: session, measure: n, observedAt: e.time };
    if (d !== undefined && m !== undefined && d !== m) {
      figures[n] = makeReading({ ...base, value: m, state: "conflicting", source: "declared header and measured", reason: `declared ${d}, measured ${m}` }, now, staleAfterMs);
    } else {
      figures[n] = makeReading({ ...base, value: m ?? null, source: headerCase === "ok" ? "declared header and measured" : "measured", reason: m === undefined ? "the figure was not reported" : null }, now, staleAfterMs);
    }
  }
  return { session, figures, headerCase, measuredOnly: headerCase !== "ok" };
}
