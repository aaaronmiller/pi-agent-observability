// Review 4, finding 4: a second ack of one batch does not rewrite the file. Finding 5: no count of the whole buffer on the emit or drain path.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureBuffer } from "../adapters/shared/buffer";
import { ObsClient } from "../adapters/shared/obs-client";
import { ProducerState, SeqSource } from "../adapters/shared/producer-state";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-r4a-")); roots.push(d); return d; };
const loss = (l: any) => ({ producer_id: "p", producer_epoch: 1, seq: 9_000_000 + l.from_seq, session_id: l.session_id, name: "capture.loss", kind: "risk", payload: l });
const ev = (seq: number, pad = 200) => ({ producer_id: "p", producer_epoch: 1, seq, session_id: "s", name: "heartbeat", payload: { pad: "x".repeat(pad) } });
const make = (d: string) => new CaptureBuffer(join(d, "buf"), "p", { limitBytes: 50 * 1024 * 1024, machineId: "m", lossEvent: loss });
const fillFast = (b: CaptureBuffer, n: number) => writeFileSync(b.path, Array.from({ length: n }, (_, i) => JSON.stringify(ev(i))).join("\n") + "\n", { mode: 0o600 });
const names = (d: string) => readdirSync(join(d, "buf")).sort();

describe("two drainers acking one batch", () => {
  test("the second ack changes nothing: same file, same size, same time, same side files, same waiting events", () => {
    const d = dir();
    const a = make(d), b = make(d);
    fillFast(a, 12_000); // about 3 MB, larger than the size an ack may rewrite
    const batch = a.peek(50);
    expect(b.peek(50).map((e) => e.seq)).toEqual(batch.map((e) => e.seq)); // both drainers took the same batch
    a.ack(batch);
    const st = statSync(a.path), files = names(d);
    b.ack(batch);                                                         // the second drainer acks the same events
    const after = statSync(a.path);
    expect(after.ino).toBe(st.ino); expect(after.size).toBe(st.size); expect(after.mtimeMs).toBe(st.mtimeMs);
    expect(names(d)).toEqual(files);
    expect(a.peek(1)[0].seq).toBe(50);
    expect(a.count()).toBe(11_950);
  }, 60_000);

  test("only events still waiting are acked: a batch partly taken by another drainer moves the head to the end of the batch", () => {
    const d = dir();
    const a = make(d);
    fillFast(a, 200);
    const batch = a.peek(50);
    a.ack(batch.slice(0, 30));     // another drainer got its first thirty through
    a.ack(batch);                  // this one acks all fifty
    expect(a.peek(1)[0].seq).toBe(50);
    expect(a.count()).toBe(150);
  });

  test("an event taken from the middle of a large waiting part is not removed by a rewrite: it stays and is sent again", () => {
    const d = dir();
    const a = make(d);
    fillFast(a, 12_000);
    const st = statSync(a.path);
    a.ack([ev(9000)]);
    expect(statSync(a.path).ino).toBe(st.ino);
    expect(a.count()).toBe(12_000);
  }, 60_000);
});

describe("no count on the emit or drain path", () => {
  test("a fresh process's emit and a drain against a dead server never count the buffer", async () => {
    const d = dir();
    const seed = make(d);
    fillFast(seed, 5000); // a buffer that already waits
    const real = CaptureBuffer.prototype.count;
    let counted = 0;
    CaptureBuffer.prototype.count = function (this: CaptureBuffer) { counted++; return real.call(this); };
    try {
      const c = new ObsClient({ session_id: "s", cwd: "/w", pool: "claude-code", tags: [] }, "http://127.0.0.1:1", "t", new SeqSource("p", new ProducerState(join(d, "state"))), join(d, "buf"));
      c.emit("custom", { custom_type: "x", data: 1 });
      await c.drain(30);
      expect(counted).toBe(0);
    } finally { CaptureBuffer.prototype.count = real; }
  }, 30_000);
});
