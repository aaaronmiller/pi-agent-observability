// Review 4, finding 3: every redaction pattern runs in linear time, so no input (a tool result, an argument, a pasted file) can hold
// the buffer lock or the harness. The inputs below are the adversarial shapes: long runs with many near-matches and no end.
import { expect, test } from "bun:test";
import { redactText, redactValue, MAX_SCAN_CHARS } from "../adapters/shared/redact";

const SIZE = 40_000;
const rep = (s: string) => s.repeat(Math.ceil(SIZE / s.length)).slice(0, SIZE);
const shapes: Record<string, string> = {
  "dashed words": rep("a-"),
  "dotted words": rep("a."),
  "one long word": "a".repeat(SIZE),
  "key repeated": rep("KEY"),
  "password repeated": rep("password"),
  "token names with quotes": rep("token\"x"),
  "name equals quote, never closed": rep("secret=\"a "),
  "at signs": rep("a@"),
  "email local part, no at": rep("a.b+c%d-"),
  "domain labels after at": "a@" + rep("b."),
  "scheme dots": rep("a.") + "://",
  "url userinfo colons": "http://" + rep("a:"),
  "scheme repeated": rep("http://a:"),
  "bearer words": rep("Bearer "),
  "private key opens": rep(["-----BEGIN PRIV", "ATE KEY-----"].join("")),
  "flags": rep("--token "),
  "short password flag": rep(" -pa"),
  "cookies": rep("cookie:"),
  "prompts": rep("a@b "),
  "tilde users": rep("~a"),
  "home paths": rep(["/ho", "me/a "].join("")),
};
// The best of twenty-five runs, in CPU time: a loaded machine adds waiting to the wall clock and noise to single runs, and neither says anything about the pattern.
const time = (f: () => void): number => { let best = Infinity; for (let i = 0; i < 25; i++) { const c0 = process.cpuUsage(); f(); const c = process.cpuUsage(c0); best = Math.min(best, (c.user + c.system) / 1000); } return best; };

for (const [name, input] of Object.entries(shapes)) {
  test(`${name}: ${SIZE} characters in under 20 ms`, () => {
    redactText("warm up a-b password=x"); // compile the patterns once
    const ms = time(() => { redactText(input); });
    expect(ms).toBeLessThan(20);
  });
}

test("text longer than the scan cap is cut, never passed on unscanned", () => {
  const long = "x".repeat(MAX_SCAN_CHARS + 5000) + " tail-marker";
  const out = redactText(long);
  expect(out.length).toBeLessThan(MAX_SCAN_CHARS + 100);
  expect(out).not.toContain("tail-marker");
});

test("a very long word is not passed on whole: it is a blob, not a name", () => {
  const blob = "a".repeat(5000);
  expect(redactText(`before ${blob} after`)).not.toContain(blob);
});

test("redacting a tool-call argument object of 40 KB strings stays fast", () => {
  const args = { command: shapes["dashed words"], file_text: shapes["key repeated"], more: [shapes["at signs"]] };
  const ms = time(() => { redactValue(args); });
  expect(ms).toBeLessThan(60);
});

test("claude code tool arguments are cut before redaction: a 5 MB write argument costs no more than a small one", async () => {
  const { truncateArgs } = await import("../adapters/claude-code");
  const big = { file_path: "/w/a.txt", content: "x ".repeat(2_500_000), nested: { deep: { deeper: { a: { b: { c: { d: "too deep" } } } } } }, list: Array.from({ length: 5000 }, (_, i) => `item-${i}`) };
  const { args, truncated } = truncateArgs(big);
  expect(truncated).toBe(true);
  expect(JSON.stringify(args).length).toBeLessThan(40_000);
  expect((args as any).content.length).toBe(2000);
  const small = truncateArgs({ file_path: "/w/a.txt", content: "hi" });
  expect(small).toEqual({ args: { file_path: "/w/a.txt", content: "hi" }, truncated: false });
});

test("redaction of an emit's payload runs before the buffer lock is taken, not inside it", async () => {
  const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ObsClient } = await import("../adapters/shared/obs-client");
  const { ProducerState, SeqSource } = await import("../adapters/shared/producer-state");
  const d = mkdtempSync(join(tmpdir(), "obs-r4r-"));
  try {
    const c = new ObsClient({ session_id: "s", cwd: "/w", pool: "claude-code", tags: [] }, "http://127.0.0.1:1", "t", new SeqSource("p-red", new ProducerState(join(d, "state"))), join(d, "buf"));
    const seen: boolean[] = [];
    const payload = { get text() { seen.push(existsSync(join(d, "buf", ".lock"))); return "plain"; } };
    c.emit("custom", payload as any);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((held) => held === false)).toBe(true); // the getter ran while redacting: the lock was not held
  } finally { rmSync(d, { recursive: true, force: true }); }
});
