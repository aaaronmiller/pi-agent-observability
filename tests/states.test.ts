import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, prepare } from "../apps/observability/db";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { createReadService } from "../apps/observability/read-interface/service";
import { sessionStatsReadings } from "../apps/observability/read-interface/stats-readings";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-states-")); roots.push(d); return d; };
const NOW = Date.parse("2026-11-27T12:00:00.000Z");
let n = 0;
const ev = (payload: Record<string, unknown>, at: string) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: "p", producer_epoch: 1, seq: ++n, source: "harness-a", machine_id: "machine-a", harness: "harness-a",
  session_id: "s1", occurred_at: at, kind: "discovery", name: "heartbeat", payload,
});

test("one value of each of the five states read through the read interface shows its state, source and age; unavailable is never zero (SC-005)", async () => {
  const s = openEventStore(join(dir(), "state", "events.sqlite"));
  ingestBatch(s, [
    ev({ model: "m1", provider: { value: "p1", state: "estimated", observed_at: "2026-11-27T11:59:50.000Z" }, effort: { value: "high", state: "conflicting", observed_at: "2026-11-27T11:59:50.000Z", last_known_value: "low" } }, "2026-11-27T11:59:50.000Z"),
    ev({ session_class: "x" }, "2026-11-27T10:00:00.000Z"),
  ], { now: () => "2026-11-27T11:59:51.000Z" });
  const svc = createReadService({ store: () => s, token: "t", now: () => NOW });
  const res = await svc.handle(new Request("http://127.0.0.1/read/session?session=s1", { headers: { Host: "127.0.0.1", Authorization: "Bearer t" } })).json() as any;
  const by = Object.fromEntries(res.readings.map((r: any) => [r.measure, r]));
  expect(by.model.state).toBe("observed");
  expect(by.provider.state).toBe("estimated");
  expect(by.effort.state).toBe("conflicting");
  expect(by.session_class.state).toBe("stale"); // ten o'clock reading, two hours old
  expect(by.last_event_at).toBeDefined();
  const missing = createReadService({ store: () => s, token: "t", now: () => NOW });
  const agent = await missing.handle(new Request("http://127.0.0.1/read/agent-figures?session=s1", { headers: { Host: "127.0.0.1", Authorization: "Bearer t" } })).json() as any;
  const tokens = agent.readings.find((r: any) => r.measure === "tokens_used");
  expect(tokens).toMatchObject({ state: "unavailable", value: null });
  for (const r of [...res.readings, ...agent.readings]) {
    expect(typeof r.state).toBe("string");
    expect(typeof r.source).toBe("string");
    expect(typeof r.observed_at).toBe("string");
  }
  s.close();
});

test("the session figures of the existing routes answer unavailable, not zero, when the session reported none", () => {
  const db = createDb(join(dir(), "legacy.sqlite"));
  const q = prepare(db);
  const row = q.getSessionStats.get({ $session_id: "none" }) as any;
  const out = sessionStatsReadings("none", row, null, "2026-11-27T12:00:00.000Z");
  for (const m of ["total_tokens", "input_tokens", "output_tokens", "total_cost"]) {
    expect(out[m]).toMatchObject({ state: "unavailable", value: null, source: "events" });
  }
  expect(JSON.stringify(out)).not.toMatch(/"value":0/);
});

test("figures that were reported keep their value as observed", () => {
  const out = sessionStatsReadings("s", { total_tokens: 30, input_tokens: 10, output_tokens: 20, total_cost: 0.5, error_count: 0 }, { latest_input: 5, latest_ts: "2026-11-27T11:00:00.000Z" }, "2026-11-27T12:00:00.000Z");
  expect(out.total_tokens).toMatchObject({ state: "observed", value: 30 });
  expect(out.error_count).toMatchObject({ state: "observed", value: 0 });
});
