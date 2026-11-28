// Review 3, finding 2: taking events out of the buffer must not reread and rewrite the whole file. A small head record moves
// instead, and a crash between a send and the move leaves the events to be sent again, never lost.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureBuffer } from "../adapters/shared/buffer";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-drain-")); roots.push(d); return d; };
const loss = (l: any) => ({ producer_id: "p", producer_epoch: 1, seq: 9_000_000 + l.from_seq, session_id: l.session_id, name: "capture.loss", kind: "risk", payload: l });
const ev = (seq: number, pad = 200) => ({ producer_id: "p", producer_epoch: 1, seq, session_id: "s", name: "heartbeat", payload: { pad: "x".repeat(pad) } });
const make = (d: string, limit = 50 * 1024 * 1024) => new CaptureBuffer(join(d, "buf"), "p", { limitBytes: limit, machineId: "m", lossEvent: loss });
const fill = (b: CaptureBuffer, n: number) => { for (let i = 0; i < n; i++) b.append(ev(i)); };
/** A buffer holding n events at once (written as a file, the way a long outage leaves it). */
const fillFast = (b: CaptureBuffer, n: number) => { writeFileSync(b.path, Array.from({ length: n }, (_, i) => JSON.stringify(ev(i))).join("\n") + "\n", { mode: 0o600 }); };

describe("draining the buffer", () => {
  test("a drain of many events rewrites nothing until the last ack: the file keeps its inode and size, only the head record moves", () => {
    // Review 4, finding 10: no rate and no wall-clock bound (both moved with the load of the machine). What made the old drain slow was a
    // rewrite of the whole file per ack, and that is counted here: the file is the same file after every ack but the one that empties it.
    const d = dir();
    const b = make(d);
    fillFast(b, 12_000);
    const before = statSync(b.path);
    let taken = 0, steps = 0;
    for (;;) {
      const batch = b.peek(50);
      if (batch.length === 0) break;
      b.ack(batch);
      taken += batch.length; steps++;
      if (taken < 12_000) { const now = statSync(b.path); expect(now.ino).toBe(before.ino); expect(now.size).toBe(before.size); expect(now.mtimeMs).toBe(before.mtimeMs); }
    }
    expect(taken).toBe(12_000);
    expect(steps).toBe(240);
    expect(b.count()).toBe(0);
  }, 60_000);

  test("an ack of the first events leaves the file as it is and moves only the head record", () => {
    const d = dir();
    const b = make(d);
    fill(b, 200);
    const before = statSync(b.path);
    b.ack(b.peek(50));
    const after = statSync(b.path);
    expect(after.ino).toBe(before.ino);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(b.peek(1)[0].seq).toBe(50);
    expect(b.count()).toBe(150);
    expect(make(d).count()).toBe(150); // another process reading the same folder agrees
  });

  test("a crash between the send and the ack sends the events again and loses none", () => {
    const d = dir();
    const b = make(d);
    fill(b, 120);
    const sent = b.peek(50); // sent to the store; the process dies before the ack
    const next = make(d);
    expect(next.peek(50).map((e) => e.seq)).toEqual(sent.map((e) => e.seq));
    expect(next.count()).toBe(120);
  });

  test("a damaged, stale or out-of-range head record counts as zero, so nothing is skipped", () => {
    const d = dir();
    const b = make(d);
    fill(b, 100);
    b.ack(b.peek(30));
    const head = `${b.path}.head`;
    const good = readFileSync(head, "utf8");
    expect(make(d).peek(1)[0].seq).toBe(30);
    for (const bad of ["garbage\n", good.slice(0, 20), good.replace(/ \d{20} /, " " + "9".repeat(20) + " "), good.replace(/^\d{20}/, "0".repeat(20)), good.replace(/\d$/m, (c) => String((Number(c) + 1) % 10)).replace(/(\d{20}) (\d{20})/, "$1 " + String(statSync(b.path).size + 5).padStart(20, "0"))]) {
      writeFileSync(head, bad, { mode: 0o600 });
      expect(make(d).peek(1)[0].seq).toBe(0);
    }
  });

  test("events appended after an ack are kept, and taking all of them empties the file", () => {
    const d = dir();
    const b = make(d);
    fill(b, 10);
    b.ack(b.peek(10));
    expect(statSync(b.path).size).toBe(0);
    b.append(ev(10));
    expect(b.peek(5).map((e) => e.seq)).toEqual([10]);
    expect(b.count()).toBe(1);
  });

  test("an ack of events that are not the first waiting ones removes exactly those", () => {
    const d = dir();
    const b = make(d);
    fill(b, 6);
    b.ack([ev(2), ev(4)]);
    expect(b.peek(10).map((e) => e.seq)).toEqual([0, 1, 3, 5]);
    expect(b.count()).toBe(4);
  });
});
