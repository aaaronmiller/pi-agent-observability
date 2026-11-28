// Review 4, finding 6: a deleted or damaged producers.json can no longer make a start reuse (producer, epoch, seq), and the store
// counts and refuses a reused sequence instead of silently ignoring it.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { ProducerState, SeqSource } from "../adapters/shared/producer-state";
import { ENVELOPE_VERSION, type EnvelopeEvent } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-r4e-")); roots.push(d); return d; };
const ev = (o: Partial<EnvelopeEvent> = {}): EnvelopeEvent => ({
  envelope_version: ENVELOPE_VERSION, producer_id: "p", producer_epoch: 5, seq: 1, source: "harness-a", machine_id: "m",
  occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: { n: 1 }, rebuilt: false, ...o,
});

describe("epoch per process start", () => {
  test("after producers.json is deleted, a new start does not reuse an (epoch, seq) of an earlier start", () => {
    const d = dir();
    const s1 = new SeqSource("p", new ProducerState(d));
    const used = new Set<string>();
    for (let i = 0; i < 10; i++) used.add(`${s1.epoch}:${s1.next()}`);
    unlinkSync(join(d, "producers.json"));                       // the file is gone: numbers restart from zero
    const s2 = new SeqSource("p", new ProducerState(d));
    for (let i = 0; i < 10; i++) expect(used.has(`${s2.epoch}:${s2.next()}`)).toBe(false);
    expect(s2.epoch).toBeGreaterThan(s1.epoch);                  // and it still sorts after the earlier start
  });

  test("starts in one process always take rising epochs, even within one millisecond", () => {
    const d = dir();
    let last = 0;
    for (let i = 0; i < 300; i++) { const e = new ProducerState(d).start("p"); expect(e).toBeGreaterThan(last); last = e; }
  });

  test("a start and a reservation cost no flush: producers.json is written without fsync", () => {
    const d = dir();
    const src = require("node:fs").readFileSync(join(import.meta.dir, "../adapters/shared/producer-state.ts"), "utf8");
    expect(src).toContain("JSON.stringify(doc), false)");
    new ProducerState(d).reserve("p", 64);
  });
});

describe("the store and a reused sequence", () => {
  test("a different event under a stored key is refused and counted; a resend of the same event is ignored", () => {
    const s = openEventStore(join(dir(), "state", "events.sqlite"));
    expect(s.insert(ev(), "t1")).toBe("accepted");
    expect(s.insert(ev(), "t2")).toBe("ignored");
    expect(s.insert(ev({ name: "other", payload: { n: 2 } }), "t3")).toBe("reused");
    expect(s.insert(ev({ occurred_at: "2026-11-27T11:00:00.000Z" }), "t4")).toBe("reused");
    expect(s.reusedSequences()).toEqual([{ producer_id: "p", producer_epoch: 5, count: 2, first_at: "t3", last_at: "t4" }]);
    expect(s.countEvents()).toBe(1);
    s.close();
  });

  test("intake answers a reused sequence as refused with its own reason, records it, and the first event stays", () => {
    const s = openEventStore(join(dir(), "state", "events.sqlite"));
    const a = ingestBatch(s, [ev()]);
    expect(a.accepted).toBe(1);
    const b = ingestBatch(s, [ev({ name: "other" })]);
    expect(b.refused).toEqual([{ index: 0, source: "harness-a", refusal_reason: "reused_sequence" }]);
    expect(s.refusals().some((r) => r.refusal_reason === "reused_sequence")).toBe(true);
    expect(s.allEvents().filter((e) => e.producer_id === "p").length).toBe(1);
    s.close();
  });
});
