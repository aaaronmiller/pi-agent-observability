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

// Second review, finding 7: a holder known to be dead is replaced at once; the wait stays only when liveness is unknown.
test("a lock whose recorded holder is provably gone is taken at once, however young it is", () => {
  const d = tmp();
  const lock = join(d, ".lock");
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), `2147483000 - dead-token\n`); // fresh lock, dead holder
  const t = Date.now();
  expect(withLock(d, () => "got it", 3000)).toBe("got it");
  expect(Date.now() - t).toBeLessThan(500);
});

test("a lock whose holder was a real process that was killed is taken at once", async () => {
  const d = tmp();
  const holder = Bun.spawn(["bun", "-e", `import { withLock } from ${JSON.stringify(join(import.meta.dir, "../adapters/shared/safe-fs"))}; withLock(${JSON.stringify(d)}, () => { console.log("held"); Bun.sleepSync(60000); }, 3000);`], { stdout: "pipe", stderr: "ignore" });
  const reader = holder.stdout.getReader();
  await reader.read(); // "held"
  holder.kill(); await holder.exited;
  const t = Date.now();
  expect(withLock(d, () => "got it", 3000)).toBe("got it");
  expect(Date.now() - t).toBeLessThan(500);
}, 60_000);

test("a lock with no readable owner is still waited for (liveness unknown), and a live holder is never broken", () => {
  const d = tmp();
  mkdirSync(join(d, ".lock")); // no owner file: being made, or from before owners were kept
  const t = Date.now();
  expect(() => withLock(d, () => "never", 300)).toThrow("state lock busy");
  expect(Date.now() - t).toBeGreaterThanOrEqual(290);
});
