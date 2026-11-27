import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { agentFiguresAnswer, AGENT_FIGURES } from "../apps/observability/read-interface/answers";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
let n = 0;
const ev = (name: string, payload: Record<string, unknown>, at: string) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: "p", producer_epoch: 1, seq: ++n, source: "harness-a", machine_id: "machine-a", harness: "harness-a",
  session_id: "s1", occurred_at: at, kind: "discovery", name, payload,
});
const fixture = { context_window_size: 200000, context_in_use: 52000, compaction_level: 1, compaction_count: 2, tokens_used: 91000, tokens_per_second: 40, provider_latency: 850, running_time: 1200 };

test("a fixture agent reporting the eight figures gives a latest record with all eight, each a Reading with state, marked measured, equal to the fixture", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-af-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(s, [ev("heartbeat", { ...fixture, context_in_use: 100 }, "2026-11-27T11:50:00.000Z"), ev("heartbeat", fixture, "2026-11-27T11:59:00.000Z")], { now: () => "2026-11-27T11:59:01.000Z" });
  const a: any = agentFiguresAnswer(s, "s1", { nowMs: Date.parse("2026-11-27T12:00:00.000Z"), staleSeconds: () => 300 });
  expect(a.readings.map((r: any) => r.measure)).toEqual([...AGENT_FIGURES]);
  for (const r of a.readings) {
    expect(r).toMatchObject({ value: (fixture as any)[r.measure], state: "observed", basis: "measured", source: "harness-a" });
  }
  s.close();
});

test("a figure the agent did not report is unavailable, not zero, and has no basis", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-af-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(s, [ev("heartbeat", { tokens_used: 5 }, "2026-11-27T11:59:00.000Z")]);
  const a: any = agentFiguresAnswer(s, "s1", { nowMs: Date.parse("2026-11-27T12:00:00.000Z"), staleSeconds: () => 300 });
  const tps = a.readings.find((r: any) => r.measure === "tokens_per_second");
  expect(tps).toMatchObject({ value: null, state: "unavailable" });
  expect(tps.basis).toBeUndefined();
  expect(a.readings.find((r: any) => r.measure === "tokens_used")).toMatchObject({ value: 5, basis: "measured" });
  s.close();
});
