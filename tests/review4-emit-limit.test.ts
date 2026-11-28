// Review 4, finding 1: an emit that crosses the real 50 MB limit only appends. Keeping the file within its limit is a separate
// bounded step (CaptureBuffer.maintain), linear in the data, resumable, and the extension's push never throws into the host.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureBuffer } from "../adapters/shared/buffer";
import extension from "../extension/pi-observability";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-r4-")); roots.push(d); return d; };
const REAL_LIMIT = 50 * 1024 * 1024; // the real limit: a smaller one would not show the cost that grows with size
const loss = (l: any) => ({ producer_id: "p", producer_epoch: 1, seq: 9_000_000 + l.from_seq, session_id: l.session_id, name: "capture.loss", kind: "risk", payload: l });
const ev = (seq: number, session: string, pad = 200) => ({ producer_id: "p", producer_epoch: 1, seq, session_id: session, name: "heartbeat", payload: { pad: "x".repeat(pad) } });
const make = (d: string, limit = REAL_LIMIT) => new CaptureBuffer(join(d, "buf"), "p", { limitBytes: limit, machineId: "m", lossEvent: loss });
/** Writes a buffer file of about `bytes`, every record numbered by its position, spread over `sessions` sessions; returns the number of records. */
function fillBytes(b: CaptureBuffer, bytes: number, sessions: number): number {
  const lines: string[] = [];
  let total = 0, n = 0;
  while (total < bytes) { const l = JSON.stringify(ev(n, `s${n % sessions}`)); lines.push(l); total += l.length + 1; n++; }
  writeFileSync(b.path, lines.join("\n") + "\n", { mode: 0o600 });
  return n;
}
const cpuMs = (f: () => void): number => { const c0 = process.cpuUsage(); f(); const c = process.cpuUsage(c0); return (c.user + c.system) / 1000; };
const files = (d: string) => readdirSync(join(d, "buf")).filter((f) => !f.startsWith(".")).sort();
const read = (b: CaptureBuffer) => readFileSync(b.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("an emit at the real limit", () => {
  test("the emit that crosses 50 MB appends one line and nothing else: same file, no copy, no loss record, no temporary file", () => {
    const d = dir();
    const b = make(d);
    const n = fillBytes(b, REAL_LIMIT - 300, 40);
    const before = statSync(b.path);
    expect(before.size).toBeLessThan(REAL_LIMIT);
    const names = files(d);
    let grown = 0;
    const worst: number[] = [];
    for (let i = 0; i < 5; i++) {
      grown += Buffer.byteLength(JSON.stringify(ev(n + i, "s1"))) + 1;
      worst.push(cpuMs(() => b.append(ev(n + i, "s1"))));
    }
    const after = statSync(b.path);
    expect(after.size).toBeGreaterThan(REAL_LIMIT);        // the limit was crossed by these emits
    expect(after.ino).toBe(before.ino);                    // the same file: nothing was rewritten
    expect(after.size).toBe(before.size + grown);          // exactly the appended lines
    expect(files(d)).toEqual(names);                        // no temporary or side file
    expect(b.losses).toEqual([]);                           // nothing was dropped on the emit path
    expect(Math.max(...worst)).toBeLessThan(50);            // CPU milliseconds (measured about 1; the structure above is the proof)
  }, 120_000);

  test("every step of upkeep is bounded, and no capture is lost without a count", () => {
    const d = dir();
    const b = make(d);
    const n = fillBytes(b, REAL_LIMIT + 6 * 1024 * 1024, 40);
    expect(read(b)[0].seq).toBe(0);
    let steps = 0;
    while (b.maintain(0) > 0) steps++;       // a budget of zero: exactly one step per call
    expect(steps).toBeGreaterThan(50);       // it really was done in pieces
    // Bounded by work, not by a clock (a clock moves with the load of the machine): no step read more than a chunk and one record.
    expect(b.stats.maxStepBytes).toBeLessThanOrEqual(256 * 1024 + 4096);
    expect(b.stats.steps).toBeGreaterThanOrEqual(steps);
    const lines = read(b);
    const losses = lines.filter((l) => l.name === "capture.loss");
    const kept = lines.filter((l) => l.name !== "capture.loss");
    expect(statSync(b.path).size).toBeLessThanOrEqual(REAL_LIMIT);
    expect(kept[kept.length - 1].seq).toBe(n - 1);                       // the newest is never dropped
    const droppedCount = losses.reduce((a, l) => a + l.payload.count_dropped, 0);
    expect(kept.length + droppedCount).toBe(n);                           // every capture is either kept or counted
    expect(kept[0].seq).toBe(droppedCount);                               // the oldest were the ones dropped
    expect(b.losses.reduce((a, l) => a + l.count_dropped, 0)).toBe(droppedCount);
    // per session: the range is the least and the greatest number dropped for it
    for (const l of losses) {
      const k = Number(String(l.payload.session_id).slice(1));
      expect(l.payload.from_seq % 40).toBe(k);
      expect(l.payload.to_seq % 40).toBe(k);
      expect(l.payload.count_dropped).toBe((l.payload.to_seq - l.payload.from_seq) / 40 + 1);
    }
    expect(losses.length).toBe(40);
  }, 180_000);

  test("upkeep stopped part way and taken up by another process gives the same result as one run", () => {
    const d = dir();
    const a = make(d, 600_000);
    const n = fillBytes(a, 900_000, 7);
    for (let i = 0; i < 3; i++) a.maintain(0);
    const other = make(d, 600_000);                  // a later process: it has only the saved marks
    other.maintain(0);
    a.maintain(0);                                   // and the first one steps again, interleaved
    other.settle(); a.settle();
    const lines = read(a);
    const dropped = lines.filter((l) => l.name === "capture.loss").reduce((s, l) => s + l.payload.count_dropped, 0);
    expect(lines.filter((l) => l.name !== "capture.loss").length + dropped).toBe(n);
    expect(statSync(a.path).size).toBeLessThanOrEqual(600_000);
    expect(lines.filter((l) => l.name === "capture.loss").length).toBe(7);
  }, 60_000);

  test("more sessions than the count table holds are counted together, and nothing is lost", () => {
    const d = dir();
    const b = make(d, 400_000);
    const n = fillBytes(b, 700_000, 900);
    b.settle();
    const lines = read(b);
    const dropped = lines.filter((l) => l.name === "capture.loss").reduce((s, l) => s + l.payload.count_dropped, 0);
    expect(lines.filter((l) => l.name !== "capture.loss").length + dropped).toBe(n);
    expect(lines.filter((l) => l.name === "capture.loss").length).toBeLessThanOrEqual(65);
  }, 60_000);
});

describe("the extension's push", () => {
  test("never throws into the host, whatever happens to the buffer file", async () => {
    const d = dir();
    const state = join(d, "state");
    const bufDir = join(state, "capture-buffer");
    mkdirSync(bufDir, { recursive: true, mode: 0o700 });
    const elsewhere = join(d, "elsewhere.txt");
    writeFileSync(elsewhere, "");
    symlinkSync(elsewhere, join(bufDir, "pi-extension.ndjson")); // a link in the buffer's place: every append is refused
    const saved: Record<string, string | undefined> = {};
    const env = { OBS_LOCAL_STATE: state, OBS_SERVER_URL: "http://127.0.0.1:1", OBS_AUTH_TOKEN: "token-for-the-push-test" };
    for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
    const handlers = new Map<string, (e: any, c: any) => any>();
    const pi: any = { registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {}, on: (n: string, h: any) => handlers.set(n, h), version: "1.0.0" };
    try {
      extension(pi);
      const ctx = { cwd: join(d, "work"), sessionManager: { getSessionId: () => "session-push", getSessionFile: () => undefined }, model: { provider: "p", id: "m" }, ui: { notify: () => {} } };
      await handlers.get("session_start")?.({ reason: "startup" }, ctx);
      for (let i = 0; i < 3; i++) await handlers.get("turn_start")?.({ turnIndex: i }, ctx);
      expect(readFileSync(elsewhere, "utf8")).toBe(""); // the link was never followed
    } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  }, 30_000);
});
