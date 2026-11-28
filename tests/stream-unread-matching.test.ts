// Review 7 follow-up (security review of the unread cap). Each case below is a way the first version of the cap could be fooled or could
// hurt another client; see apps/observability/stream-unread.ts.
import { expect, test } from "bun:test";
import { sendQueues, UnreadTracker } from "../apps/observability/stream-unread";

const head = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const row = (sl: number, local: string, remote: string, st: string, tx: number) => `   ${sl}: ${local} ${remote} ${st} ${tx.toString(16).padStart(8, "0")}:00000000 00:00000000 00000000  1000        0 ${sl} 1 1`;

test("two clients with the same port from different addresses are two connections, not one", () => {
  const text = [head, row(0, "0100007F:A8F0", "0100007F:D431", "01", 0), row(1, "0100007F:A8F0", "0200007F:D431", "01", 9000)].join("\n");
  const m = sendQueues(text, 0xA8F0);
  expect(m.size).toBe(2);
  expect([...m.values()].sort((a, b) => a - b)).toEqual([0, 9000]);
});

test("a connection that is leaving (TIME_WAIT) is not a reading of a live stream", () => {
  const text = [head, row(0, "0100007F:A8F0", "0100007F:D431", "06", 0)].join("\n");
  expect(sendQueues(text, 0xA8F0).size).toBe(0);
});

test("bytes given in the same turn as an empty reading are not credited: the runtime may not have written them yet", () => {
  const t = new UnreadTracker();
  t.observe(500);
  t.give(5_000_000);
  t.observe(0);
  expect(t.unread()).toBe(5_000_000);
  t.observe(0); // a whole tick later with the queue still empty: now they have had time to reach the kernel
  expect(t.unread()).toBe(0);
});

test("with no reading at all (no kernel table here, or no row for the stream) the stream is bounded by what it has been given, not unbounded", () => {
  const t = new UnreadTracker();
  t.give(9_000_000);
  t.observe(null); t.observe(null);
  expect(t.wouldBe(1)).toBeGreaterThan(8 * 1024 * 1024);
});

import { kernelKeys, sampleOnce, nextDelayMs } from "../apps/observability/stream-unread";

test("an IPv4 client, an IPv4-mapped client and an IPv6 client are found under the keys the kernel prints", () => {
  expect(kernelKeys("127.0.0.1", 0xD431)[0]).toBe("0100007F:D431");
  expect(kernelKeys("127.0.0.1", 0xD431)[1]).toBe("0000000000000000FFFF00000100007F:D431");
  expect(kernelKeys("::ffff:127.0.0.1", 0xD431)).toEqual(kernelKeys("127.0.0.1", 0xD431));
  expect(kernelKeys("::1", 0xD431)).toEqual(["00000000000000000000000001000000:D431"]);
  expect(kernelKeys("2001:db8::1", 1)).toEqual(["B80D0120000000000000000001000000:0001"]);
  expect(kernelKeys("not an address", 1)).toEqual([]);
});

test("one tick reads the table once however many streams are watched, and each stream is told its own row", async () => {
  let reads = 0;
  const watched = Array.from({ length: 50 }, (_, i) => ({ keys: [`0100007F:${(0x1000 + i).toString(16).toUpperCase()}`], tracker: new UnreadTracker() }));
  watched.forEach((w) => w.tracker.give(100));
  const queues = new Map<string, number>(watched.map((w, i) => [w.keys[0], i === 7 ? 0 : 5000]));
  await sampleOnce(async () => { reads++; return queues; }, watched);
  await sampleOnce(async () => { reads++; return queues; }, watched);
  expect(reads).toBe(2);
  expect(watched[7].tracker.unread(), "the stream with the empty queue is credited").toBe(0);
  expect(watched[8].tracker.unread(), "another stream's empty queue does not credit this one").toBe(100);
});

test("a stream with no row in the table is credited nothing", async () => {
  const w = { keys: ["0100007F:ABCD"], tracker: new UnreadTracker() };
  w.tracker.give(100);
  await sampleOnce(async () => new Map(), [w]); await sampleOnce(async () => new Map(), [w]);
  expect(w.tracker.unread()).toBe(100);
});

test("a slow read slows the tick down, within a bound", () => {
  expect(nextDelayMs(250, 1)).toBe(250);
  expect(nextDelayMs(250, 100)).toBe(2000);
  expect(nextDelayMs(250, 100_000)).toBe(5000);
});

import { unreadCap } from "../apps/observability/stream-unread";

test("finding 7: the unread cap is never below the window budget, so a budget-sized burst to a healthy reader cannot trip it", () => {
  expect(unreadCap(1_000_000, 4_194_304)).toBe(4_194_304);
  expect(unreadCap(8_388_608, 4_194_304)).toBe(8_388_608);
  expect(unreadCap(4_194_304, 4_194_304)).toBe(4_194_304);
});

// ── Review 8: mutants of the kernel-table code ──
test("M5: where two rows share a client key the LARGER queue is kept, whichever row comes first", () => {
  const a = row(0, "0100007F:A8F0", "0100007F:D431", "01", 9000);
  const b = row(1, "0100007F:A8F0", "0100007F:D431", "01", 100);
  expect(sendQueues([head, a, b].join("\n"), 0xA8F0).get("0100007F:D431")).toBe(9000);
  expect(sendQueues([head, b, a].join("\n"), 0xA8F0).get("0100007F:D431")).toBe(9000);
});

test("M7: the server's port must be the exact end of the local address, not any text inside it (port 0x0100 against address 0100007F)", () => {
  const text = [head, row(0, "0100007F:A8F0", "0100007F:D431", "01", 7), row(1, "0100007F:0100", "0200007F:D432", "01", 9)].join("\n");
  const m = sendQueues(text, 0x0100);
  expect([...m.keys()]).toEqual(["0200007F:D432"]);
  expect(sendQueues(text, 0x00F0).size, "a port that is only the tail of another does not match").toBe(0);
});

test("M10: an address with :: must leave at least one group for it to stand for", () => {
  expect(kernelKeys("1:2:3:4:5:6:7::8", 1), "eight groups already, :: has nothing to fill").toEqual([]);
  expect(kernelKeys("1:2:3:4:5:6:7::", 1).length).toBe(1);
  expect(kernelKeys("::", 1)).toEqual(["00000000000000000000000000000000:0001"]);
  expect(kernelKeys("1:2:3:4:5:6:7:8", 1).length).toBe(1);
  expect(kernelKeys("1:2:3:4:5:6:7", 1), "seven groups and no ::").toEqual([]);
});

// Finding 8, assessed: the unread figure is credited only when a sample finds the send queue EMPTY. A reader on a slow or high-latency link
// that is fed steadily always has some unacknowledged bytes in flight, so no sample sees the queue empty and it is cut after the cap
// although it reads everything. The kernel's table gives only the queue length, not the acknowledged bytes, so a fix by "progress" cannot be
// told from a stalled reader whose kernel queue is full while the runtime holds the rest (held row H-57). Declared failing, as the cue.
test.failing("finding 8 (held H-57): a healthy reader with a steady in-flight queue and a fed rate under the budget is not cut at the unread cap", () => {
  const t = new UnreadTracker();
  const CAP = 8 * 1024 * 1024;
  let cut = false;
  for (let tick = 0; tick < 2000 && !cut; tick++) {
    if (t.wouldBe(20_000) > CAP) cut = true; else t.give(20_000); // 20 KB per tick, far under the 4 MB window budget
    t.observe(30_000); // always about 30 KB in flight (RTT longer than the tick), never empty at a sample
  }
  expect(cut).toBe(false);
});
