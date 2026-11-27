import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore, type EventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { WatchdogRunner } from "../apps/observability/watchdog/runner";
import { agentRules } from "../apps/observability/watchdog/rules";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const T0 = Date.parse("2026-11-27T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const ALERT_TIME = 120;

function store(): EventStore {
  const d = mkdtempSync(join(tmpdir(), "obs-as-")); roots.push(d);
  return openEventStore(join(d, "state", "events.sqlite"));
}
let seq = 0;
const ev = (sid: string, name: string, at: number, payload: Record<string, unknown> = {}) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: `producer-${sid}`, producer_epoch: 1, seq: seq++, source: "harness-a", machine_id: "machine-a",
  occurred_at: iso(at), kind: "discovery", name, payload, session_id: sid,
});

describe("agent silent and failed", () => {
  test("ten of ten fixture trials: a headless agent killed without a word is named within the alert time", () => {
    let pass = 0;
    for (let trial = 0; trial < 10; trial++) {
      const s = store();
      const sid = `session-${trial}`;
      const killedAt = T0 + trial * 7000;
      ingestBatch(s, [ev(sid, "session.start", T0, { session_class: "headless", heartbeat_interval_seconds: 60 }), ev(sid, "heartbeat", killedAt)], { now: () => iso(killedAt) });
      let now = killedAt;
      const w = new WatchdogRunner(s, agentRules({ alertTimeSeconds: ALERT_TIME }), () => now);
      w.tick(); // still alive
      expect(s.alerts()).toHaveLength(0);
      now = killedAt + (60 + ALERT_TIME) * 1000; // the heartbeat last expected plus the alert time
      w.tick();
      if (s.alerts().some((a) => a.subject === sid && ["agent_silent", "agent_failed"].includes(a.rule))) pass++;
    }
    expect(pass).toBe(10);
  });

  test("an operator session that goes quiet is not reported", () => {
    const s = store();
    ingestBatch(s, [ev("session-op", "session.start", T0, { session_class: "operator" }), ev("session-op", "heartbeat", T0)], { now: () => iso(T0) });
    new WatchdogRunner(s, agentRules({ alertTimeSeconds: ALERT_TIME }), () => T0 + 3_600_000).tick();
    expect(s.alerts()).toHaveLength(0);
  });

  test("a session whose class is not declared is never reported as a failed headless agent", () => {
    const s = store();
    ingestBatch(s, [ev("session-x", "session.start", T0, {}), ev("session-x", "heartbeat", T0)], { now: () => iso(T0) });
    new WatchdogRunner(s, agentRules({ alertTimeSeconds: ALERT_TIME }), () => T0 + 3_600_000).tick();
    expect(s.alerts()).toHaveLength(0);
  });

  test("a headless agent that ended cleanly is not reported; one that ended failed is agent_failed", () => {
    const s = store();
    ingestBatch(s, [
      ev("ok", "session.start", T0, { session_class: "headless" }), ev("ok", "session.end", T0 + 1000, { outcome: "succeeded" }),
      ev("bad", "session.start", T0, { session_class: "headless" }), ev("bad", "session.end", T0 + 1000, { outcome: "failed" }),
    ], { now: () => iso(T0) });
    new WatchdogRunner(s, agentRules({ alertTimeSeconds: ALERT_TIME }), () => T0 + 5000).tick();
    expect(s.alerts().map((a) => [a.rule, a.subject])).toEqual([["agent_failed", "bad"]]);
  });
});
