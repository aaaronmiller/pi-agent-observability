import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { WatchdogRunner } from "../apps/observability/watchdog/runner";
import { sourceRules } from "../apps/observability/watchdog/rules";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const T0 = Date.parse("2026-11-27T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const list = [
  { source: "adapter-a", type: "harness", interval_seconds: 60 },
  { source: "reader-a", type: "reader", interval_seconds: 60 },
  { source: "collector-a", type: "machine", interval_seconds: 60 },
];
let seq = 0;
const ev = (source: string, machine: string, at: number) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: `producer-${source}`, producer_epoch: 1, seq: seq++, source, machine_id: machine,
  occurred_at: iso(at), kind: "discovery", name: "heartbeat", payload: {},
});

function setup(sources: string[], stopped: string[]) {
  const d = mkdtempSync(join(tmpdir(), "obs-ss-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  for (const src of sources) {
    const last = stopped.includes(src) ? T0 : T0 + 300_000;
    ingestBatch(s, [ev(src, "machine-a", last)], { now: () => iso(last) });
  }
  return s;
}

describe("source silent", () => {
  test("an adapter, a reader and a collector that stop are each named with their machine, within the alert time", () => {
    const s = setup(["adapter-a", "reader-a", "collector-a", "other-live"], ["adapter-a", "reader-a", "collector-a"]);
    const w = new WatchdogRunner(s, sourceRules({ alertTimeSeconds: 120, sourceList: list }), () => T0 + 60_000 + 120_000);
    w.tick();
    expect(s.alerts().map((a) => a.subject).sort()).toEqual(["adapter-a@machine-a", "collector-a@machine-a", "reader-a@machine-a"]);
    expect(s.alerts().every((a) => a.rule === "source_silent")).toBe(true);
  });
  test("a live source and a source with no stated rhythm raise nothing", () => {
    const s = setup(["adapter-a", "other-live"], []);
    new WatchdogRunner(s, sourceRules({ alertTimeSeconds: 120, sourceList: list }), () => T0 + 300_000 + 30_000).tick();
    expect(s.alerts()).toEqual([]);
    const s2 = setup(["other-live"], ["other-live"]);
    new WatchdogRunner(s2, sourceRules({ alertTimeSeconds: 120, sourceList: list }), () => T0 + 3_600_000).tick();
    expect(s2.alerts()).toEqual([]);
  });
  test("the alert closes when the source arrives again", () => {
    const s = setup(["adapter-a"], ["adapter-a"]);
    let now = T0 + 400_000;
    const w = new WatchdogRunner(s, sourceRules({ alertTimeSeconds: 120, sourceList: list }), () => now);
    w.tick();
    expect(s.openAlert("source_silent", "adapter-a@machine-a")).not.toBeNull();
    ingestBatch(s, [ev("adapter-a", "machine-a", now)], { now: () => iso(now) });
    w.tick();
    expect(s.openAlert("source_silent", "adapter-a@machine-a")).toBeNull();
  });
});
