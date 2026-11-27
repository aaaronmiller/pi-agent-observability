import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

test("a stale lock left by a dead process is broken by exactly one of many real processes, and the lock is never held twice", async () => {
  const worker = join(import.meta.dir, "fixtures/lock-worker.ts");
  for (let round = 0; round < 4; round++) {
    const d = mkdtempSync(join(tmpdir(), "obs-lock-")); roots.push(d);
    writeFileSync(join(d, "counter"), "0");
    mkdirSync(join(d, ".lock"));
    const old = new Date(Date.now() - 3600_000);
    utimesSync(join(d, ".lock"), old, old); // the dead holder's lock, an hour old
    const procs = Array.from({ length: 16 }, () => Bun.spawn(["bun", "run", worker, d, "15"], { stdout: "pipe", stderr: "pipe" }));
    for (const p of procs) expect(await p.exited).toBe(0);
    expect(existsSync(join(d, "violations")) ? readFileSync(join(d, "violations"), "utf8") : "").toBe("");
    expect(Number(readFileSync(join(d, "counter"), "utf8"))).toBe(16 * 15);
  }
}, 120000);

import { rmdirSync, statSync } from "node:fs";
import { withLock } from "../adapters/shared/safe-fs";

test("a breaker that judged the lock stale does not remove a fresh lock another process took in the meantime", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-lock-")); roots.push(d);
  const lock = join(d, ".lock");
  mkdirSync(lock);
  const old = new Date(Date.now() - 3600_000);
  utimesSync(lock, old, old);
  let fresh = 0;
  // between "B saw it stale" and "B removes it", A breaks the stale lock and takes a fresh one
  const beforeBreak = () => { if (!fresh) { rmdirSync(lock); mkdirSync(lock); fresh = statSync(lock).ino; } };
  expect(() => withLock(d, () => "never", 150, { staleMs: 1000, beforeBreak })).toThrow("state lock busy");
  expect(existsSync(lock)).toBe(true);
  expect(statSync(lock).ino).toBe(fresh); // A's lock is the one still there
});
