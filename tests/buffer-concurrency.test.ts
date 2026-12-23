import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureBuffer } from "../adapters/shared/buffer";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-cc-")); roots.push(d); return d; };
const loss = (l: any) => ({ producer_id: "p", producer_epoch: 1, seq: 9999, session_id: l.session_id, name: "capture.loss", payload: l });
const ev = (seq: number) => ({ producer_id: "p", producer_epoch: 1, seq, session_id: "s", name: "heartbeat", payload: {} });

describe("many real processes share one buffer and one producer state", () => {
  test("no duplicate or skipped sequence, no lost record, and flushes racing appends lose nothing", async () => {
    const d = dir();
    const got: any[] = [];
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { const b = await req.json(); got.push(...b); return Response.json({ accepted: b.length, ignored: 0, refused: [] }); } });
    try {
      const env = { PATH: process.env.PATH!, HOME: d, OBS_LOCAL_STATE: join(d, "state"), OBS_CAPTURE_BUFFER_SIZE: String(50 * 1024 * 1024) };
      const url = `http://127.0.0.1:${srv.port}`;
      const worker = join(import.meta.dir, "fixtures/concurrent-worker.ts");
      const run = (mode: string, arg: string) => Bun.spawn(["bun", "run", worker, mode, url, arg], { env, stdout: "pipe", stderr: "pipe" });
      const procs = [...Array.from({ length: 12 }, () => run("emit", "10")), run("flush", "2500"), run("flush", "2500")];
      for (const p of procs) await p.exited;
      await run("flush", "1500").exited;
      // Sequence numbers are reserved in blocks (review 3, finding 6), so the numbers of all processes together have holes where a block
      // was not used up. What the store checks is one producer and epoch (one process): its numbers must follow each other with no
      // gap, no number may be handed out twice, and every emitted event must arrive once.
      const keys = got.map((e) => `${e.producer_epoch}:${e.seq}`);
      expect(new Set(keys).size).toBe(120);
      expect(new Set(got.map((e) => e.seq)).size).toBe(120); // no number handed out twice, whichever epoch
      const byEpoch = new Map<number, number[]>();
      for (const k of new Set(keys)) { const [ep, sq] = k.split(":").map(Number); byEpoch.set(ep, [...(byEpoch.get(ep) ?? []), sq]); } // two flushing processes may send one batch twice; the store drops a repeat
      expect(byEpoch.size).toBe(12);
      for (const seqs of byEpoch.values()) { const s = [...seqs].sort((a, b) => a - b); expect(s.length).toBe(10); expect(s[9] - s[0]).toBe(9); }
    } finally { srv.stop(true); }
  }, 60000);
});

describe("buffer file integrity", () => {
  test("a torn last record from a crash does not swallow the next record, and is not sent", () => {
    const d = dir();
    const b = new CaptureBuffer(join(d, "buf"), "p", { limitBytes: 1e6, machineId: "m", lossEvent: loss });
    b.append(ev(1));
    appendFileSync(b.path, '{"producer_id":"p","producer_epoch":1,"seq":2,"na'); // killed mid-write: no newline
    b.append(ev(3));
    expect(b.peek(10).map((e) => e.seq)).toEqual([1, 3]);
    expect(b.count()).toBe(2);
  });
  test("ack removes only the records confirmed, keeping what another process appended since the peek", () => {
    const d = dir();
    const b = new CaptureBuffer(join(d, "buf"), "p", { limitBytes: 1e6, machineId: "m", lossEvent: loss });
    b.append(ev(1)); b.append(ev(2));
    const sent = b.peek(50);
    const other = new CaptureBuffer(join(d, "buf"), "p", { limitBytes: 1e6, machineId: "m", lossEvent: loss });
    other.append(ev(3));
    b.ack(sent);
    expect(b.peek(10).map((e) => e.seq)).toEqual([3]);
  });
  test("the buffer file is owner-only and a link in its place is refused", () => {
    const d = dir();
    const b = new CaptureBuffer(join(d, "buf"), "p", { limitBytes: 1e6, machineId: "m", lossEvent: loss });
    b.append(ev(1));
    expect(statSync(b.path).mode & 0o777).toBe(0o600);
    rmSync(b.path);
    const target = join(d, "elsewhere.txt");
    writeFileSync(target, "");
    symlinkSync(target, b.path);
    expect(() => b.append(ev(2))).toThrow();
    expect(statSync(target).size).toBe(0);
  });
  test("appending allocates the sequence under the buffer lock, so file order is sequence order", () => {
    const d = dir();
    const b = new CaptureBuffer(join(d, "buf"), "p", { limitBytes: 1e6, machineId: "m", lossEvent: loss });
    let n = 0;
    for (let i = 0; i < 5; i++) b.appendWith(() => ev(n++));
    expect(b.peek(10).map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
  });
});
