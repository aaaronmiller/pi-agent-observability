// Finding 13: aggregate definitions. Crashed sessions leave the count, stale rates are not added, one Reading-form
// value does not null the sum, and empty or unusable data is unavailable with a reason, never an observed 0.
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
const NOW = Date.parse("2026-11-27T12:00:00.000Z");
const setup = (events: any[], freshSeconds?: number) => {
  const d = mkdtempSync(join(tmpdir(), "obs-aggd-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(s, events);
  const svc = createReadService({ store: () => s, token: TOKEN, now: () => NOW, aggregateFreshSeconds: freshSeconds });
  return async () => {
    const a: any = await (await svc.handle(new Request("http://127.0.0.1/read/aggregate", { headers: { Host: "127.0.0.1", Authorization: `Bearer ${TOKEN}` } }))).json();
    return Object.fromEntries(a.readings.map((r: any) => [r.measure, r]));
  };
};

test("a session that crashed (silent past the window, never ended) leaves the agent count and is counted as excluded", async () => {
  const by = await setup([
    ev("live", "session.start", "2026-11-27T11:50:00.000Z"), ev("live", "model.call", "2026-11-27T11:59:30.000Z", { tokens_per_second: 10 }),
    ev("dead", "session.start", "2026-11-26T08:00:00.000Z"), ev("dead", "model.call", "2026-11-26T08:05:00.000Z", { tokens_per_second: 99 }),
  ], 300)();
  expect(by.agent_count).toMatchObject({ value: 1, state: "observed", excluded_stale: 1 });
  expect(by.tokens_per_second).toMatchObject({ value: 10, state: "observed", excluded_stale: 1 }); // the dead session's 99 is not added
});

test("a Reading-form tokens_per_second is used by its value, and one unusable value is excluded and counted, not nulling the sum", async () => {
  const by = await setup([
    ev("a", "session.start", "2026-11-27T11:58:00.000Z"), ev("a", "model.call", "2026-11-27T11:59:00.000Z", { tokens_per_second: { value: 7, state: "observed" } }),
    ev("b", "session.start", "2026-11-27T11:58:00.000Z"), ev("b", "model.call", "2026-11-27T11:59:00.000Z", { tokens_per_second: 5 }),
    ev("c", "session.start", "2026-11-27T11:58:00.000Z"), ev("c", "model.call", "2026-11-27T11:59:00.000Z", { tokens_per_second: { value: null, state: "unavailable" } }),
    ev("d", "session.start", "2026-11-27T11:58:00.000Z"), ev("d", "model.call", "2026-11-27T11:59:00.000Z", { tokens_per_second: "fast" }),
  ], 300)();
  expect(by.tokens_per_second).toMatchObject({ value: 12, state: "observed", excluded_unusable: 2 });
});

test("an empty store, and running agents with no usable rate, answer unavailable with a reason, never an observed zero", async () => {
  const empty = await setup([], 300)();
  for (const m of ["agent_count", "work_completed", "tokens_per_second"]) {
    expect(empty[m]).toMatchObject({ value: null, state: "unavailable" });
    expect(typeof empty[m].reason).toBe("string");
  }
  const noRate = await setup([ev("a", "session.start", "2026-11-27T11:59:00.000Z")], 300)();
  expect(noRate.agent_count).toMatchObject({ value: 1, state: "observed" });
  expect(noRate.tokens_per_second).toMatchObject({ value: null, state: "unavailable" });
  expect(noRate.tokens_per_second.reason).toContain("no running agent");
});

test("when every running session is stale the count is unavailable with the reason, not zero", async () => {
  const by = await setup([ev("dead", "session.start", "2026-11-26T08:00:00.000Z")], 300)();
  expect(by.agent_count).toMatchObject({ value: null, state: "unavailable", excluded_stale: 1 });
});
