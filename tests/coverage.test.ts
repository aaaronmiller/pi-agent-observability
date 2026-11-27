import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { coverageAnswer } from "../apps/observability/read-interface/answers";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-cov-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
let seq = 0;
const ev = (machine: string, harness: string) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: `p-${machine}-${harness}`, producer_epoch: 1, seq: ++seq, source: harness, machine_id: machine, harness,
  occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: {},
});
const T = (s: string) => Date.parse(s);
const ctx = (nowMs: number, expectedPairs?: [string, string][]) => ({ nowMs, staleSeconds: () => 300, expectedPairs });
const find = (c: any, m: string, h: string) => c.entries.find((e: any) => e.machine_id === m && e.harness === h);

describe("coverage", () => {
  test("lists every expected machine and harness pair with its last arrival; the one that stopped is not_arriving, and returns on its next event", () => {
    const s = fresh();
    ingestBatch(s, [ev("machine-a", "harness-a"), ev("machine-b", "harness-a")], { now: () => "2026-11-27T10:00:00.000Z" });
    ingestBatch(s, [ev("machine-a", "harness-a")], { now: () => "2026-11-27T10:09:00.000Z" }); // machine-b stopped
    let c: any = coverageAnswer(s, ctx(T("2026-11-27T10:10:00.000Z")));
    expect(c.entries).toHaveLength(2);
    expect(find(c, "machine-a", "harness-a")).toMatchObject({ expected: true, arrival_state: "arriving", last_arrival_at: "2026-11-27T10:09:00.000Z" });
    expect(find(c, "machine-b", "harness-a")).toMatchObject({ expected: true, arrival_state: "not_arriving", last_arrival_at: "2026-11-27T10:00:00.000Z" });
    ingestBatch(s, [ev("machine-b", "harness-a")], { now: () => "2026-11-27T10:10:00.000Z" });
    c = coverageAnswer(s, ctx(T("2026-11-27T10:10:30.000Z")));
    expect(find(c, "machine-b", "harness-a").arrival_state).toBe("arriving");
  });
  test("an expected pair that never sent anything is listed as not_arriving with no last arrival", () => {
    const s = fresh();
    ingestBatch(s, [ev("machine-a", "harness-a")], { now: () => "2026-11-27T10:00:00.000Z" });
    const c: any = coverageAnswer(s, ctx(T("2026-11-27T10:00:30.000Z"), [["machine-a", "harness-a"], ["machine-b", "harness-b"]]));
    expect(find(c, "machine-b", "harness-b")).toMatchObject({ expected: true, arrival_state: "not_arriving", last_arrival_at: null });
  });
  test("a pair that sent events but is not in a configured expected list is shown as not expected", () => {
    const s = fresh();
    ingestBatch(s, [ev("machine-a", "harness-a"), ev("machine-c", "harness-c")], { now: () => "2026-11-27T10:00:00.000Z" });
    const c: any = coverageAnswer(s, ctx(T("2026-11-27T10:00:30.000Z"), [["machine-a", "harness-a"]]));
    expect(find(c, "machine-c", "harness-c")).toMatchObject({ expected: false });
  });
});
