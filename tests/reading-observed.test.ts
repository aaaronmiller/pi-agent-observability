// Finding 4: a redacted or non-numeric value never carries the state `observed` on a numeric figure.
import { expect, test } from "bun:test";
import { makeReading } from "../shared/reading";
import { REDACTED } from "../adapters/shared/redact";

const at = "2026-11-27T10:00:00.000Z";
test("a redacted value is unavailable with a reason, never observed", () => {
  const r = makeReading({ subject: "s", measure: "total_tokens", value: REDACTED, state: "observed", source: "events", observed_at: at });
  expect(r.state).toBe("unavailable");
  expect(r.value).toBeNull();
  expect(r.reason).toContain("redaction");
});
test("a non-numeric value for a numeric figure is unavailable, never observed", () => {
  for (const measure of ["total_tokens", "tokens_per_second", "input_tokens", "total_cost"]) {
    const r = makeReading({ subject: "s", measure, value: "abc", state: "observed", source: "events", observed_at: at });
    expect(r.state, measure).toBe("unavailable");
  }
});
test("a number, and a text value of a text figure, stay observed", () => {
  expect(makeReading({ subject: "s", measure: "total_tokens", value: 5, state: "observed", source: "e", observed_at: at }).state).toBe("observed");
  expect(makeReading({ subject: "s", measure: "model", value: "model-a", state: "observed", source: "e", observed_at: at }).state).toBe("observed");
});
