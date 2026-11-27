// Finding 7: a lock names its owner. A lock whose holder is alive is never broken, and a holder whose lock was
// broken and retaken never removes the next holder's lock.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLock } from "../adapters/shared/safe-fs";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "obs-lockowner-")); roots.push(d); return d; };

test("a holder whose lock was broken and retaken by another process does not remove the other's lock", () => {
  const d = tmp();
  const lock = join(d, ".lock");
  const theirs = "someone-elses-token";
  withLock(d, () => {
    // while this holder is still inside, the lock is broken and taken by the next holder
    unlinkSync(join(lock, "owner")); rmdirSync(lock);
    mkdirSync(lock); writeFileSync(join(lock, "owner"), `${process.pid} - ${theirs}\n`);
  }, 1000, { staleMs: 1000 });
  expect(existsSync(lock)).toBe(true);
  expect(readFileSync(join(lock, "owner"), "utf8")).toContain(theirs);
});

test("a lock whose holder process is alive is never broken, however old it is", () => {
  const d = tmp();
  const lock = join(d, ".lock");
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), `${process.pid} - alive-token\n`); // this very process holds it
  const old = new Date(Date.now() - 3600_000);
  require("node:fs").utimesSync(lock, old, old);
  expect(() => withLock(d, () => "never", 200, { staleMs: 50 })).toThrow("state lock busy");
  expect(readFileSync(join(lock, "owner"), "utf8")).toContain("alive-token");
});

test("a lock whose holder process is gone is broken once it is old", () => {
  const d = tmp();
  const lock = join(d, ".lock");
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), `2147483000 - dead-token\n`);
  const old = new Date(Date.now() - 3600_000);
  require("node:fs").utimesSync(lock, old, old);
  expect(withLock(d, () => "got it", 1000, { staleMs: 50 })).toBe("got it");
});

test("three real processes: a holder that outlives the stale age is waited for, never broken, and nobody overlaps", async () => {
  const worker = join(import.meta.dir, "fixtures/lock-hold-worker.ts");
  const d = tmp();
  const run = (label: string) => Bun.spawn(["bun", "run", worker, d, label, "150", label === "A" ? "1500" : "300", "8000"], { stdout: "pipe", stderr: "pipe" });
  const a = run("A");
  await Bun.sleep(400); // A is inside
  const b = run("B"), c = run("C");
  for (const p of [a, b, c]) expect(await p.exited).toBe(0);
  const at = (label: string, what: string) => Number(new RegExp(`${label} ${what} ([0-9.]+)`).exec(readFileSync(join(d, "log"), "utf8"))![1]);
  expect(at("B", "in")).toBeGreaterThanOrEqual(at("A", "out"));
  expect(at("C", "in")).toBeGreaterThanOrEqual(at("A", "out"));
  const [first, second] = at("B", "in") < at("C", "in") ? ["B", "C"] : ["C", "B"];
  expect(at(second, "in")).toBeGreaterThanOrEqual(at(first, "out"));
  expect(existsSync(join(d, ".lock"))).toBe(false);
}, 60000);
