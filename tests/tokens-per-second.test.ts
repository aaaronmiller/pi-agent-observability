import { expect, test } from "bun:test";
import { tokensPerSecond } from "../adapters/shared/speed";
import { loadSettings, settingValue } from "../apps/observability/settings";

const AT = "2026-11-27T10:00:00.000Z";

test("200 output tokens over 2 seconds of generation give 100", () => {
  expect(tokensPerSecond(200, 2000, AT, "s1")).toMatchObject({ value: 100, state: "observed", measure: "tokens_per_second" });
});

test("200 tokens over 10 milliseconds give an unavailable Reading, not undefined and not a large number", () => {
  const r = tokensPerSecond(200, 10, AT, "s1");
  expect(r).toMatchObject({ value: null, state: "unavailable" });
  expect(r.reason).toContain("short generation time");
});

test("the short generation time is the setting; no first token and no output tokens are unavailable too", () => {
  const s = loadSettings({ env: {} });
  if (!s.ok) throw new Error("settings");
  const short = settingValue<number>(s.settings, "short_generation_time");
  expect(tokensPerSecond(200, short - 1, AT, "s1", short).state).toBe("unavailable");
  expect(tokensPerSecond(200, short, AT, "s1", short).state).toBe("observed");
  expect(tokensPerSecond(200, undefined, AT, "s1").state).toBe("unavailable");
  expect(tokensPerSecond(0, 5000, AT, "s1").state).toBe("unavailable");
});
