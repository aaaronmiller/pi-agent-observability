/** Output speed as a Reading (REQ-172): below the short generation time the rate is noise, so it is `unavailable`, never undefined and never a huge number. */
import { makeReading, type Reading } from "../../shared/reading.ts";

export const DEFAULT_SHORT_GENERATION_MS = 50;

export function tokensPerSecond(
  outputTokens: number, generationMs: number | undefined, observedAt: string, subject: string, shortMs: number = DEFAULT_SHORT_GENERATION_MS,
): Reading {
  const base = { subject, measure: "tokens_per_second", source: "harness", observed_at: observedAt };
  if (generationMs === undefined || !(generationMs >= shortMs) || !(outputTokens > 0)) {
    return makeReading({ ...base, value: null, state: "unavailable", reason: generationMs === undefined ? "no first token seen" : outputTokens > 0 ? "generation time below the short generation time" : "no output tokens" });
  }
  return makeReading({ ...base, value: Math.round((outputTokens / generationMs) * 1000), state: "observed" });
}
