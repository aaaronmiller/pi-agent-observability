// Finding 10: the session answer orders by sequence within a producer; the clock only orders producers against each other.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { sessionAnswer } from "../apps/observability/read-interface/answers";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const ev = (producer: string, epoch: number, seq: number, at: string, name = "heartbeat") => ({
  envelope_version: ENVELOPE_VERSION, producer_id: producer, producer_epoch: epoch, seq, source: "harness-a", machine_id: "machine-a", session_id: "s1",
  occurred_at: at, kind: "discovery" as const, name, payload: { model: `m-${producer}-${seq}` }, rebuilt: false,
});
const ctx = { nowMs: Date.parse("2026-11-27T12:00:00Z"), staleSeconds: () => 3600 };
const open = () => { const d = mkdtempSync(join(tmpdir(), "obs-sorder-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };

test("one producer whose clock runs backwards is still read in sequence order", () => {
  const s = open();
  // the clock steps back between seq 2 and seq 3 (a correction), and seq 1 carries the latest time
  s.insert(ev("a", 1, 1, "2026-11-27T10:00:09.000Z"), "2026-11-27T10:01:00.000Z");
  s.insert(ev("a", 1, 2, "2026-11-27T10:00:05.000Z"), "2026-11-27T10:01:00.000Z");
  s.insert(ev("a", 1, 3, "2026-11-27T10:00:01.000Z"), "2026-11-27T10:01:00.000Z");
  const ans = sessionAnswer(s, "s1", ctx);
  expect((ans.events ?? []).map((e) => e.seq)).toEqual([1, 2, 3]);
  const model = ans.readings.find((r) => r.measure === "model")!;
  expect(model.value).toBe("m-a-3"); // the latest by sequence, not by clock
  s.close();
});

test("a new epoch comes after the old one whatever the clock says", () => {
  const s = open();
  s.insert(ev("a", 1, 7, "2026-11-27T10:00:09.000Z"), "x");
  s.insert(ev("a", 2, 1, "2026-11-27T10:00:01.000Z"), "x");
  expect((sessionAnswer(s, "s1", ctx).events ?? []).map((e) => [e.producer_epoch, e.seq])).toEqual([[1, 7], [2, 1]]);
  s.close();
});

test("two producers are merged by time, compared as instants (an offset is honoured), ties by producer name", () => {
  const s = open();
  s.insert(ev("a", 1, 1, "2026-11-27T10:00:00.000Z"), "x");
  s.insert(ev("a", 1, 2, "2026-11-27T10:00:04.000Z"), "x");
  s.insert(ev("b", 1, 1, "2026-11-27T15:30:02.000+05:30"), "x"); // 10:00:02Z
  s.insert(ev("c", 1, 1, "2026-11-27T10:00:04.000Z"), "x"); // ties with a#2
  const order = (sessionAnswer(s, "s1", ctx).events ?? []).map((e) => `${e.producer_id}${e.seq}`);
  expect(order).toEqual(["a1", "b1", "a2", "c1"]);
  s.close();
});
