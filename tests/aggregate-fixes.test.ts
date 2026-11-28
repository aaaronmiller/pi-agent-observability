// Finding 6: aggregate corner cases: resumed sessions, duplicate outcomes, no outcome producer, a clock in the future, an unavailable class.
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
const TOKEN = "aggregate-fixes-token-1234567890";
let n = 0;
const ev = (session: string, name: string, at: string, payload: Record<string, unknown> = {}) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: `p-${session}`, producer_epoch: 1, seq: ++n, source: "harness-a", machine_id: "machine-a",
  occurred_at: at, kind: "discovery", name, session_id: session, payload,
});
const get = async (svc: ReturnType<typeof createReadService>, path: string) =>
  (await svc.handle(new Request(`http://127.0.0.1/read/${path}`, { headers: { Host: "127.0.0.1", Authorization: `Bearer ${TOKEN}` } }))).json() as Promise<any>;
const store = () => { const d = mkdtempSync(join(tmpdir(), "obs-aggfix-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
const by = (a: any) => Object.fromEntries(a.readings.map((r: any) => [r.measure, r]));

test("a session resumed with the same id after its end is counted again", async () => {
  const s = store();
  ingestBatch(s, [ev("s1", "session.start", "2026-11-27T10:00:00.000Z"), ev("s1", "session.end", "2026-11-27T10:00:10.000Z"), ev("s1", "session.start", "2026-11-27T10:00:20.000Z"), ev("s1", "heartbeat", "2026-11-27T10:00:30.000Z")]);
  const svc = createReadService({ store: () => s, token: TOKEN, now: () => Date.parse("2026-11-27T10:00:40.000Z") });
  expect(by(await get(svc, "aggregate")).agent_count).toMatchObject({ value: 1, state: "observed" });
  s.close();
});

test("a session that started, ended and did not resume is not counted", async () => {
  const s = store();
  ingestBatch(s, [ev("s1", "session.start", "2026-11-27T10:00:00.000Z"), ev("s1", "session.end", "2026-11-27T10:00:10.000Z"), ev("s2", "session.start", "2026-11-27T10:00:12.000Z")]);
  const svc = createReadService({ store: () => s, token: TOKEN, now: () => Date.parse("2026-11-27T10:00:40.000Z") });
  expect(by(await get(svc, "aggregate")).agent_count.value).toBe(1);
  s.close();
});

test("the same succeeded outcome sent twice is counted once", async () => {
  const s = store();
  ingestBatch(s, [ev("s1", "session.start", "2026-11-27T10:00:00.000Z"), ev("s1", "run.outcome", "2026-11-27T10:00:10.000Z", { outcome: "succeeded", run_id: "run-1" }), ev("s1", "run.outcome", "2026-11-27T10:00:11.000Z", { outcome: "succeeded", run_id: "run-1" }), ev("s1", "run.outcome", "2026-11-27T10:00:12.000Z", { outcome: "succeeded", run_id: "run-2" })]);
  const svc = createReadService({ store: () => s, token: TOKEN, now: () => Date.parse("2026-11-27T10:00:40.000Z") });
  expect(by(await get(svc, "aggregate")).work_completed).toMatchObject({ value: 2, state: "observed" });
  s.close();
});

test("with no run outcome ever received, work completed is unavailable with a reason, not an observed zero", async () => {
  const s = store();
  ingestBatch(s, [ev("s1", "session.start", "2026-11-27T10:00:00.000Z"), ev("s1", "heartbeat", "2026-11-27T10:00:10.000Z")]);
  const svc = createReadService({ store: () => s, token: TOKEN, now: () => Date.parse("2026-11-27T10:00:40.000Z") });
  const w = by(await get(svc, "aggregate")).work_completed;
  expect(w).toMatchObject({ value: null, state: "unavailable" });
  expect(w.reason).toContain("run.outcome");
  s.close();
});

test("a session whose clock is in the future is not live forever: arrival time bounds it", async () => {
  const s = store();
  ingestBatch(s, [ev("s1", "session.start", "2099-01-01T00:00:00.000Z"), ev("s1", "heartbeat", "2099-01-01T00:00:10.000Z")], { now: () => "2026-11-27T10:00:00.000Z" });
  const svc = createReadService({ store: () => s, token: TOKEN, now: () => Date.parse("2026-11-27T11:00:00.000Z") });
  const a = by(await get(svc, "aggregate")).agent_count;
  expect(a.state).toBe("unavailable");
  expect(a.excluded_stale).toBe(1);
  s.close();
});

test("a session class reported as unavailable is an unavailable reading, never observed", async () => {
  const s = store();
  ingestBatch(s, [ev("s1", "session.start", "2026-11-27T10:00:00.000Z", { session_class: "unavailable", model: "model-a" })]);
  const svc = createReadService({ store: () => s, token: TOKEN, now: () => Date.parse("2026-11-27T10:00:40.000Z") });
  const a = await get(svc, "session?session=s1");
  const cls = a.readings.find((r: any) => r.measure === "session_class");
  expect(cls, JSON.stringify(a)).toBeDefined();
  expect(cls).toMatchObject({ state: "unavailable", value: null });
  expect(a.readings.find((r: any) => r.measure === "model")).toMatchObject({ state: "observed", value: "model-a" });
  s.close();
});

// Review 3, finding 5: ended or running is decided by the order the events happened in (sequence within a producer), not by their timestamps.
test("an end whose clock reads earlier than its start still ends the session", async () => {
  const s = store();
  // one producer: the start is seq n+1, the end n+2, but the clock stepped back between them
  ingestBatch(s, [ev("s1", "session.start", "2026-11-27T10:00:30.000Z"), ev("s1", "session.end", "2026-11-27T10:00:10.000Z"), ev("s2", "session.start", "2026-11-27T10:00:12.000Z")]);
  const svc = createReadService({ store: () => s, token: TOKEN, now: () => Date.parse("2026-11-27T10:00:40.000Z") });
  expect(by(await get(svc, "aggregate")).agent_count.value).toBe(1); // s2 only
  s.close();
});

test("a start whose clock reads earlier than the end before it still resumes the session", async () => {
  const s = store();
  ingestBatch(s, [ev("s1", "session.start", "2026-11-27T10:00:30.000Z"), ev("s1", "session.end", "2026-11-27T10:00:35.000Z"), ev("s1", "session.start", "2026-11-27T10:00:05.000Z"), ev("s1", "heartbeat", "2026-11-27T10:00:36.000Z")]);
  const svc = createReadService({ store: () => s, token: TOKEN, now: () => Date.parse("2026-11-27T10:00:40.000Z") });
  expect(by(await get(svc, "aggregate")).agent_count).toMatchObject({ value: 1, state: "observed" });
  s.close();
});
