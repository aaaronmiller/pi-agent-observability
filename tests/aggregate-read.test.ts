import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { createReadService } from "../apps/observability/read-interface/service";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const TOKEN = "aggregate-token-1234567890";
let n = 0;
const ev = (session: string, name: string, at: string, payload: Record<string, unknown> = {}) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: `p-${session}`, producer_epoch: 1, seq: ++n, source: "harness-a", machine_id: "machine-a",
  occurred_at: at, kind: "discovery", name, session_id: session, payload,
});
const NOW = Date.parse("2026-11-27T10:01:00.000Z");
const ask = async (svc: ReturnType<typeof createReadService>) =>
  (await svc.handle(new Request("http://127.0.0.1/read/aggregate", { headers: { Host: "127.0.0.1", Authorization: `Bearer ${TOKEN}` } }))).json() as Promise<any>;

test("the agent count, the work completed and the combined tokens per second equal the fixture store and each carries its age", async () => {
  const d = mkdtempSync(join(tmpdir(), "obs-agg-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(s, [
    ev("s1", "session.start", "2026-11-27T10:00:00.000Z"), ev("s2", "session.start", "2026-11-27T10:00:01.000Z"), ev("s3", "session.start", "2026-11-27T10:00:02.000Z"),
    ev("s3", "session.end", "2026-11-27T10:00:30.000Z"),
    ev("s1", "model.call", "2026-11-27T10:00:40.000Z", { tokens_per_second: 20 }), ev("s1", "model.call", "2026-11-27T10:00:50.000Z", { tokens_per_second: 30 }),
    ev("s2", "model.call", "2026-11-27T10:00:45.000Z", { tokens_per_second: 12 }),
    ev("s1", "run.outcome", "2026-11-27T10:00:55.000Z", { outcome: "succeeded" }), ev("s2", "run.outcome", "2026-11-27T10:00:56.000Z", { outcome: "failed" }),
    ev("s3", "run.outcome", "2026-11-27T10:00:29.000Z", { outcome: "succeeded" }),
  ]);
  const svc = createReadService({ store: () => s, token: TOKEN, now: () => NOW });
  const a = await ask(svc);
  const by = Object.fromEntries(a.readings.map((r: any) => [r.measure, r]));
  expect(by.agent_count).toMatchObject({ value: 2, state: "observed" });
  expect(by.work_completed).toMatchObject({ value: 2, state: "observed" });
  expect(by.tokens_per_second).toMatchObject({ value: 42, state: "observed" }); // latest of each running agent: 30 + 12
  for (const r of a.readings) { expect(typeof r.observed_at).toBe("string"); expect(typeof r.age_seconds).toBe("number"); }
  expect(by.tokens_per_second.observed_at).toBe("2026-11-27T10:00:50.000Z");
  s.close();
});

test("with the store unreachable each of the three is unavailable, never zero", async () => {
  const svc = createReadService({ store: () => { throw new Error("no store"); }, token: TOKEN, now: () => NOW });
  const a = await ask(svc);
  expect(a.readings.map((r: any) => [r.measure, r.state, r.value])).toEqual([["agent_count", "unavailable", null], ["work_completed", "unavailable", null], ["tokens_per_second", "unavailable", null]]);
});
