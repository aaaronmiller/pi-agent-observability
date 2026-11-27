import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { sessionAnswer } from "../apps/observability/read-interface/answers";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-id-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
const ev = (producer: string, epoch: number, seq: number) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: producer, producer_epoch: epoch, seq, source: "harness-a", machine_id: "machine-a",
  session_id: "session-1", occurred_at: `2026-11-27T10:00:0${seq}.000Z`, kind: "discovery", name: "heartbeat", payload: {},
});
const ctx = { nowMs: Date.parse("2026-11-27T10:01:00.000Z"), staleSeconds: () => 300 };
const now = () => "2026-11-27T10:00:30.000Z";

describe("producer identity on read", () => {
  test("each event of the session answer shows producer, epoch and sequence; a restarted producer shows two epochs", () => {
    const s = fresh();
    ingestBatch(s, [ev("producer-a", 1, 1), ev("producer-a", 1, 2), ev("producer-a", 2, 3), ev("producer-b", 1, 1)], { now });
    const a: any = sessionAnswer(s, "session-1", ctx);
    expect(a.events).toHaveLength(4);
    expect(a.events.every((e: any) => typeof e.producer_id === "string" && Number.isInteger(e.producer_epoch) && Number.isInteger(e.seq))).toBe(true);
    const epochs = new Set(a.events.filter((e: any) => e.producer_id === "producer-a").map((e: any) => e.producer_epoch));
    expect([...epochs].sort()).toEqual([1, 2]);
  });
  test("one batch delivered three times leaves one copy of each event and reports the repeats as ignored", () => {
    const s = fresh();
    const batch = [ev("producer-a", 1, 1), ev("producer-a", 1, 2)];
    const first = ingestBatch(s, batch, { now });
    const second = ingestBatch(s, batch, { now });
    const third = ingestBatch(s, batch, { now });
    expect([first.accepted, second.ignored, third.ignored]).toEqual([2, 2, 2]);
    expect(s.countEvents()).toBe(2);
  });
});
