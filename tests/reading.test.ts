import { describe, expect, test } from "bun:test";
import { conflicting, makeReading, stale, ageSeconds, applyStaleness } from "../shared/reading";

const T0 = Date.parse("2026-11-27T10:00:00.000Z");

describe("reading", () => {
  test("has state, source and observation time", () => {
    const r = makeReading({ subject: "agent-a", measure: "tokens_used", value: 5, state: "observed", source: "harness-a", observed_at: "2026-11-27T10:00:00.000Z" });
    expect(r).toMatchObject({ state: "observed", source: "harness-a", observed_at: "2026-11-27T10:00:00.000Z", value: 5 });
  });
  test("value is null when unavailable, never 0", () => {
    const r = makeReading({ subject: "a", measure: "m", value: 0, state: "unavailable", source: "s", observed_at: "2026-11-27T10:00:00.000Z" });
    expect(r.value).toBeNull();
  });
  test("an unknown state is refused", () => {
    expect(() => makeReading({ subject: "a", measure: "m", value: 1, state: "fine" as any, source: "s", observed_at: "t" })).toThrow();
  });
  test("age is computed at answer time", () => {
    expect(ageSeconds("2026-11-27T10:00:00.000Z", T0 + 90_000)).toBe(90);
  });
  test("older than the stale age becomes stale and keeps its last known value", () => {
    const r = makeReading({ subject: "a", measure: "m", value: 7, state: "observed", source: "s", observed_at: "2026-11-27T10:00:00.000Z" });
    const fresh = applyStaleness(r, T0 + 60_000, 120);
    expect(fresh.state).toBe("observed");
    const old = applyStaleness(r, T0 + 121_000, 120);
    expect(old.state).toBe("stale");
    expect(old.last_known_value).toBe(7);
    expect(old.value).toBe(7);
  });
  test("declared and measured figures that disagree are conflicting", () => {
    const d = makeReading({ subject: "a", measure: "m", value: 10, state: "observed", source: "header", observed_at: "2026-11-27T10:00:00.000Z" });
    const m = makeReading({ subject: "a", measure: "m", value: 12, state: "observed", source: "gateway", observed_at: "2026-11-27T10:00:00.000Z" });
    expect(conflicting(d, m).state).toBe("conflicting");
    expect(conflicting(d, { ...m, value: 10 }).state).toBe("observed");
  });
  test("stale helper marks a value stale", () => {
    expect(stale(makeReading({ subject: "a", measure: "m", value: 3, state: "estimated", source: "s", observed_at: "t" })).last_known_value).toBe(3);
  });
});
