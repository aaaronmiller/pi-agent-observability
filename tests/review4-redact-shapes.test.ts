// Review 4, finding 9: key shapes that were missed, a count of tokens that was wrongly hidden, and a secret split across two fields.
import { describe, expect, test } from "bun:test";
import { redactText, redactValue, REDACTED } from "../adapters/shared/redact";

const hex = (n: number) => "0123456789abcdef".repeat(8).slice(0, n);
const alnum = (n: number) => "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789".repeat(3).slice(0, n);

describe("shapes that were missed are redacted whatever the name", () => {
  const cases: [string, string][] = [
    ["npm", "n" + "pm_" + alnum(36)],
    ["hugging face", "h" + "f_" + alnum(34)],
    ["stripe live", "s" + "k_live_" + alnum(24)],
    ["stripe test", "r" + "k_test_" + alnum(24)],
    ["gitlab", "gl" + "pat-" + alnum(20)],
    ["twilio api key", "S" + "K" + hex(32)],
    ["twilio account", "A" + "C" + hex(32)],
    ["digitalocean", "do" + "p_v1_" + hex(64)],
  ];
  for (const [name, secret] of cases) {
    test(`${name}: alone, in a sentence and in a url`, () => {
      expect(redactText(secret)).toBe(REDACTED);
      expect(redactText(`the value was ${secret} in the log`)).not.toContain(secret);
      expect(redactText(`see https://example.com/x?v=${secret}&z=1`)).not.toContain(secret);
    });
  }
});

describe("a count of tokens is not a credential", () => {
  test("max_tokens=4096 and similar counts stay readable", () => {
    for (const t of ["max_tokens=4096", "prompt_tokens=12", "MAX_TOKENS=100000", "total_tokens = 7"]) expect(redactText(t)).toBe(t);
    expect(redactText("run with max_tokens=4096 and stop")).toBe("run with max_tokens=4096 and stop");
  });
  test("a token that is a credential still is, including one named with the plural or a number", () => {
    const secret = "abcDEF123xyz456";
    expect(redactText(`API_TOKEN=${secret}`)).toBe(REDACTED);
    expect(redactText(`auth_tokens=${secret}`)).toBe(REDACTED);
    expect(redactText("API_TOKEN=12345678")).toBe(REDACTED);
  });
  test("as object values: a numeric count under max_tokens is kept", () => {
    expect(redactValue({ max_tokens: 4096, usage: { prompt_tokens: 12 } })).toEqual({ max_tokens: 4096, usage: { prompt_tokens: 12 } });
  });
});

describe("a secret split across two fields", () => {
  const whole = "s" + "k-" + alnum(30);
  test("halves in two fields of one event are both replaced", () => {
    const out: any = redactValue({ a: whole.slice(0, 12), b: whole.slice(12), c: "plain words" });
    expect(out.a).toBe(REDACTED);
    expect(out.b).toBe(REDACTED);
    expect(out.c).toBe("plain words");
  });
  test("halves in neighbouring nested fields and in a list are found too", () => {
    const out: any = redactValue({ args: { x: whole.slice(0, 10), y: whole.slice(10, 20), z: whole.slice(20) }, note: "all ok" });
    expect(JSON.stringify(out)).not.toContain(whole.slice(0, 10));
    expect(JSON.stringify(out)).not.toContain(whole.slice(20));
    expect(out.note).toBe("all ok");
    const arr: any = redactValue([whole.slice(0, 14), whole.slice(14)]);
    expect(arr).toEqual([REDACTED, REDACTED]);
  });
  test("two unrelated fields are left alone, and the cost is bounded for 400 strings of 300 characters", () => {
    expect(redactValue({ a: "hello ", b: "world" })).toEqual({ a: "hello ", b: "world" });
    const big: Record<string, string> = {};
    for (let i = 0; i < 400; i++) big["k" + i] = "word ".repeat(60);
    const c0 = process.cpuUsage(); redactValue(big); const c = process.cpuUsage(c0);
    expect((c.user + c.system) / 1000).toBeLessThan(400);
  });
});
