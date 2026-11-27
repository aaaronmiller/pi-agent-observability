import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { WatchdogRunner } from "../apps/observability/watchdog/runner";
import { workRules } from "../apps/observability/watchdog/rules";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const T0 = Date.parse("2026-11-27T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
let seq = 0;
const ev = (name: string, at: number, payload: Record<string, unknown>, session = "session-1") => ({
  envelope_version: ENVELOPE_VERSION, producer_id: "producer-a", producer_epoch: 1, seq: ++seq, source: "harness-a", machine_id: "machine-a",
  session_id: session, occurred_at: iso(at), kind: "discovery", name, payload,
});
const rules = workRules({ toolFailureRepeat: { count: 3, within_seconds: 600 }, providerErrorBurst: { count: 5, within_seconds: 300 }, contextSharePercent: 90 });

function run(events: any[], nowMs: number) {
  const d = mkdtempSync(join(tmpdir(), "obs-wr-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(s, events, { now: () => iso(nowMs) });
  new WatchdogRunner(s, rules, () => nowMs).tick();
  return s.alerts();
}
const tool = (at: number, outcome: string, name = "Read") => ev("tool.end", at, { tool_name: name, tool_outcome: outcome });

describe("work alert rules", () => {
  test("the same tool failing three times in a row within ten minutes raises one alert naming the condition and the session", () => {
    const a = run([tool(T0, "failed"), tool(T0 + 60_000, "failed"), tool(T0 + 120_000, "failed")], T0 + 130_000);
    expect(a).toHaveLength(1);
    expect(a[0].rule).toBe("tool_failing");
    expect(a[0].subject).toContain("session-1");
    expect(a[0].subject).toContain("Read");
  });
  test("two failures, or a success between them, or failures spread over more than ten minutes raise none", () => {
    expect(run([tool(T0, "failed"), tool(T0 + 60_000, "failed")], T0 + 70_000)).toEqual([]);
    expect(run([tool(T0, "failed"), tool(T0 + 60_000, "succeeded"), tool(T0 + 120_000, "failed"), tool(T0 + 130_000, "failed")], T0 + 140_000)).toEqual([]);
    expect(run([tool(T0, "failed"), tool(T0 + 400_000, "failed"), tool(T0 + 700_000, "failed")], T0 + 710_000)).toEqual([]);
  });
  test("five provider errors from one provider within five minutes raise one alert; four raise none", () => {
    const err = (i: number, p = "provider-a") => ev("model.call", T0 + i * 30_000, { provider: p, status: "error" });
    const five = run([0, 1, 2, 3, 4].map((i) => err(i)), T0 + 200_000);
    expect(five).toHaveLength(1);
    expect(five[0].rule).toBe("provider_error_burst");
    expect(five[0].subject).toContain("provider-a");
    expect(run([0, 1, 2, 3].map((i) => err(i)), T0 + 200_000)).toEqual([]);
    expect(run([0, 1, 2, 3].map((i) => err(i)).concat([err(4, "provider-b")]), T0 + 200_000)).toEqual([]);
  });
  test("context above 90 percent with no compaction raises one alert; 89 percent, or a compaction after, raises none", () => {
    const ctx = (share: number, at = T0) => ev("heartbeat", at, { context_share: share });
    const a = run([ctx(91)], T0 + 5000);
    expect(a).toHaveLength(1);
    expect(a[0].rule).toBe("context_high");
    expect(a[0].subject).toContain("session-1");
    expect(run([ctx(89)], T0 + 5000)).toEqual([]);
    expect(run([ctx(95), ev("context.compaction", T0 + 1000, {})], T0 + 5000)).toEqual([]);
  });
});
