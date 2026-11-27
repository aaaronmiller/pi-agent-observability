import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const ev = (producer: string, epoch: number, seq: number) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: producer, producer_epoch: epoch, seq, source: "harness-a", machine_id: "machine-a", session_id: "s1",
  occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery" as const, name: "heartbeat", payload: {}, rebuilt: false,
});

test("events of one session delivered shuffled read back in producer, epoch and sequence order", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-order-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  const sorted = [["a", 1, 1], ["a", 1, 2], ["a", 1, 3], ["a", 2, 4], ["a", 2, 5], ["b", 1, 1], ["b", 1, 2]] as const;
  const shuffled = [sorted[5], sorted[2], sorted[4], sorted[0], sorted[6], sorted[3], sorted[1]];
  for (const [p, e, q] of shuffled) s.insert(ev(p, e, q), "2026-11-27T10:00:01.000Z");
  const key = (x: any) => [x.producer_id, x.producer_epoch, x.seq];
  expect(s.eventsOfSession("s1").map(key)).toEqual(sorted.map((x) => [...x]));
  // sensitivity: with the ordering patched out (sequence alone, producers interleaved) the same read is not in order, so this test can fail
  const unordered = (s.db.query("SELECT producer_id, producer_epoch, seq FROM events WHERE session_id = 's1' ORDER BY seq, producer_id").all() as any[]).map(key);
  expect(unordered).not.toEqual(sorted.map((x) => [...x]));
  s.close();
});
