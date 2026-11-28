// Review 4, finding 9: stale temporary files, the gate's cap for authenticated requests, and the stream idle tracker.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureBuffer } from "../adapters/shared/buffer";
import { removeStaleTemps } from "../adapters/shared/safe-fs";
import { createGate, limitsFromEnv } from "../apps/observability/limits";
import { DEFAULT_STREAM_IDLE_MS, IdleTracker } from "../apps/observability/stream-idle";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-r4u-")); roots.push(d); return d; };
const old = (p: string, ageMs: number) => { const t = (Date.now() - ageMs) / 1000; utimesSync(p, t, t); };

describe("stale temporary files", () => {
  test("the first upkeep removes the buffer's temporaries older than five minutes and leaves younger ones, other files and other buffers' temporaries", () => {
    const d = dir();
    const bufDir = join(d, "buf");
    mkdirSync(bufDir, { mode: 0o700 });
    const mk = (n: string, ageMs: number) => { const p = join(bufDir, n); writeFileSync(p, "x".repeat(1000), { mode: 0o600 }); old(p, ageMs); return p; };
    const staleA = mk("p.ndjson.aaaaaaaaaaaaaaaaaaaaaaaa.tmp", 10 * 60_000);
    const stale37 = mk("p.ndjson.bbbbbbbbbbbbbbbbbbbbbbbb.tmp", 3_600_000);
    const young = mk("p.ndjson.cccccccccccccccccccccccc.tmp", 30_000);
    const other = mk("q.ndjson.dddddddddddddddddddddddd.tmp", 3_600_000);
    const notTmp = mk("p.ndjson.head", 3_600_000);
    const b = new CaptureBuffer(bufDir, "p", { limitBytes: 1_000_000, machineId: "m", lossEvent: () => ({} as any) });
    expect(existsSync(staleA)).toBe(true);             // nothing is removed before upkeep runs
    b.maintain(0);
    expect(existsSync(staleA)).toBe(false);
    expect(existsSync(stale37)).toBe(false);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(notTmp)).toBe(true);
  });

  test("a link or a folder with a temporary name is never followed or removed", () => {
    const d = dir();
    const target = join(d, "target.txt");
    writeFileSync(target, "keep");
    old(target, 3_600_000);
    symlinkSync(target, join(d, "p.x.tmp"));
    mkdirSync(join(d, "p.dir.tmp"));
    expect(removeStaleTemps(d, "p.", 60_000)).toBe(0);
    expect(existsSync(target)).toBe(true);
    expect(existsSync(join(d, "p.dir.tmp"))).toBe(true);
  });
});

describe("the gate keeps authenticated requests apart from the rest", () => {
  const limits = limitsFromEnv({}, 1_000_000);
  test("defaults: 16 per address for unauthenticated, 48 for authenticated, 64 in all", () => {
    expect([limits.maxInFlightPerClient, limits.maxInFlightAuthenticated, limits.maxInFlight]).toEqual([16, 48, 64]);
  });
  test("sixteen unauthenticated requests from the loopback do not shut out an authenticated adapter", () => {
    const g = createGate(limits);
    const flood = Array.from({ length: 16 }, () => g.enter("127.0.0.1"));
    expect(flood.every((x) => x !== null)).toBe(true);
    expect(g.enter("127.0.0.1")).toBeNull();                       // the seventeenth unauthenticated is refused
    const adapters = Array.from({ length: 48 }, () => g.enter("127.0.0.1", true));
    expect(adapters.every((x) => x !== null)).toBe(true);          // all forty-eight authenticated ones still get in
    expect(g.enter("127.0.0.1", true)).toBeNull();                 // and the authenticated cap holds
  });
  test("releases return the place to the right pool", () => {
    const g = createGate({ maxInFlight: 10, maxInFlightPerClient: 1, maxInFlightAuthenticated: 2 });
    const a = g.enter("x", true)!, b = g.enter("x", true)!;
    expect(g.enter("x", true)).toBeNull();
    a();
    expect(g.enter("x", true)).not.toBeNull();
    expect(g.enter("x")).not.toBeNull();
    expect(g.enter("x")).toBeNull();
    b();
  });
});

describe("a reader that has paused", () => {
  test("is idle once bytes have waited, without a break, for the whole limit; not before", () => {
    const t = new IdleTracker(1000);
    expect(t.observe(50, 0)).toBe(false);       // the first sight of waiting bytes starts the count
    expect(t.observe(50, 999)).toBe(false);
    expect(t.observe(50, 1000)).toBe(true);
  });
  test("an empty queue at any sight re-arms the limit", () => {
    const t = new IdleTracker(1000);
    t.observe(50, 0);
    expect(t.observe(0, 900)).toBe(false);      // the reader took everything
    expect(t.observe(50, 1000)).toBe(false);    // a new wait starts here
    expect(t.observe(50, 1999)).toBe(false);
    expect(t.observe(50, 2000)).toBe(true);
  });
  test("the default limit is two minutes", () => {
    expect(DEFAULT_STREAM_IDLE_MS).toBe(120_000);
  });
});
