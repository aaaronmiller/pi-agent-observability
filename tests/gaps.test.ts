import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { gapsOf, recoveredReport } from "../apps/observability/watchdog/gaps";
import { coverageAnswer } from "../apps/observability/read-interface/answers";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-gap-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
const e = (seq: number, epoch = 1, producer = "producer-a") => ({
  envelope_version: ENVELOPE_VERSION, producer_id: producer, producer_epoch: epoch, seq, source: "harness-a", machine_id: "machine-a",
  occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: {},
});
const now = () => "2026-11-27T10:01:00.000Z";
const send = (s: ReturnType<typeof fresh>, seqs: number[], epoch = 1) => ingestBatch(s, seqs.map((q) => e(q, epoch)), { now });

describe("gaps", () => {
  test("one missing sequence number gives one gap record with its range, also stored as a risk event", () => {
    const s = fresh();
    send(s, [1, 2, 4]);
    const g = gapsOf(s);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ producer_id: "producer-a", producer_epoch: 1, missing_from: 3, missing_to: 3, disorder: false, found_at: now() });
    expect(s.allEvents().filter((x) => x.name === "gap.found")).toHaveLength(1);
  });
  test("events out of order give a disorder record, not an open gap", () => {
    const s = fresh();
    send(s, [1, 3, 2]);
    const g = gapsOf(s);
    expect(g).toHaveLength(1);
    expect(g[0].disorder).toBe(true);
  });
  test("a restart with a new epoch is neither a gap nor disorder", () => {
    const s = fresh();
    send(s, [1, 2, 3]);
    send(s, [4, 5], 2);
    expect(gapsOf(s)).toEqual([]);
  });
  test("the coverage answer shows the gap", () => {
    const s = fresh();
    send(s, [1, 2, 4]);
    const c: any = coverageAnswer(s, { nowMs: 0, staleSeconds: () => 300 });
    expect(c.gaps).toHaveLength(1);
    expect(c.gaps[0]).toMatchObject({ missing_from: 3, missing_to: 3 });
  });
});

describe("recovered-event report", () => {
  test("ten missed, two lost from the buffer: eight recovered and a gap of two remains", () => {
    const s = fresh();
    send(s, [1, 2]);
    send(s, [13, 14]); // ten events (3 to 12) were missed
    expect(gapsOf(s).map((g) => [g.missing_from, g.missing_to])).toEqual([[3, 12]]);
    send(s, [3, 4, 5, 6, 7, 8, 9, 10]); // reconnect: eight arrive, 11 and 12 were lost
    const r = recoveredReport(s, "producer-a", 1, now);
    expect(r).toMatchObject({ producer_id: "producer-a", producer_epoch: 1, recovered_from: 3, recovered_to: 10, remaining_gap_count: 2, reported_at: now() });
    expect(gapsOf(s).map((g) => [g.missing_from, g.missing_to])).toEqual([[11, 12]]);
    expect(s.allEvents().filter((x) => x.name === "recovery.recovered")).toHaveLength(1);
  });
  test("after a store restart the report is the same: it reads the stored gaps", () => {
    const d = mkdtempSync(join(tmpdir(), "obs-gap2-")); roots.push(d);
    const p = join(d, "state", "events.sqlite");
    let s = openEventStore(p); send(s, [1, 2, 5]); s.close();
    s = openEventStore(p);
    const r = recoveredReport(s, "producer-a", 1, now);
    expect(r.remaining_gap_count).toBe(2);
    expect(r.recovered_from).toBeNull();
  });
});
