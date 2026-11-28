// Review 4, finding 10: the default test timeout is the 30 s of bunfig.toml, not bun's 5 s: a test that takes 6 s without its own timeout passes.
import { expect, test } from "bun:test";
test("a test of six seconds with no timeout of its own is not cut at five", async () => {
  const t = performance.now();
  await new Promise((r) => setTimeout(r, 6000));
  expect(performance.now() - t).toBeGreaterThanOrEqual(5500);
});
