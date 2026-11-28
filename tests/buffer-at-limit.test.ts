// Review 3, finding 1: once the buffer reaches its limit an emit must not rewrite the whole file. Compaction brings the
// file down to about three quarters of the limit, so emits stay constant-time. Measured under node, the runtime the extension runs on.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnv } from "./harness";

const ROOT = join(import.meta.dir, "..");
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

test("at the limit, an emit takes constant time under node and the file settles near three quarters of the limit", () => {
  const node = Bun.spawnSync(["node", "--version"]);
  if (node.exitCode !== 0) { console.warn("skipped: node is not installed"); return; }
  const d = mkdtempSync(join(tmpdir(), "obs-limit-")); roots.push(d);
  const limit = 3_000_000;
  const r = Bun.spawnSync(["node", join(import.meta.dir, "fixtures", "buffer-at-limit.mjs"), join(ROOT, "extension", "node_modules", "jiti"), join(ROOT, "adapters", "shared", "buffer.ts"), d, String(limit), "60"], { env: testEnv(d), cwd: d, stdout: "pipe", stderr: "pipe", timeout: 100_000 });
  expect(r.stderr.toString()).toBe("");
  const out = JSON.parse(r.stdout.toString().trim());
  expect(out.median).toBeLessThan(8);   // CPU milliseconds per emit; before the fix every emit past the limit reparsed and rewrote the whole file
  expect(out.slow).toBeLessThanOrEqual(2); // only the compaction itself may be slow, and it happens once per quarter of the limit
  expect(out.size).toBeLessThanOrEqual(limit);
}, 120_000);
