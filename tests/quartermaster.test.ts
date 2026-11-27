import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { createAccess } from "../apps/observability/access";
import { createReadService } from "../apps/observability/read-interface/service";
import { ENVELOPE_VERSION } from "../shared/envelope";

const fx = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/quartermaster/events.json"), "utf8"));
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-qm-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
let n = 0;
const wire = (e: any) => ({ envelope_version: ENVELOPE_VERSION, producer_id: "quartermaster", producer_epoch: 1, seq: ++n, source: "quartermaster", machine_id: "machine-a", occurred_at: e.at ?? "2026-11-27T10:00:00.000Z", kind: e.kind ?? "discovery", name: e.name, payload: e.payload });
const FULL = "full-access-token-1234567890";
const READ = "read-only-token-0987654321";
const get = (svc: ReturnType<typeof createReadService>, path: string, token: string) =>
  svc.handle(new Request(`http://127.0.0.1${path}`, { headers: { Host: "127.0.0.1", Authorization: `Bearer ${token}` } }));

test("a delivery and changes to roles, teams, job definitions, schedules and the active set are stored as delegation or placement", () => {
  const s = fresh();
  expect(ingestBatch(s, fx.events.map(wire)).accepted).toBe(6);
  const stored = s.allEvents().filter((e) => e.source === "quartermaster");
  expect(stored.map((e) => [e.name, e.kind])).toEqual(fx.events.map((e: any) => [e.name, e.kind]));
  s.close();
});

test("a client with a read-only credential reads skill load and outcome events through the read interface; its write to the intake is refused", async () => {
  const s = fresh();
  ingestBatch(s, fx.skill_events.map(wire));
  const svc = createReadService({ store: () => s, token: FULL, readOnlyTokens: [READ] });
  const all: any = await (await get(svc, "/read/skill-events", READ)).json();
  expect(all.events.map((e: any) => [e.name, e.skill])).toEqual([["skill.loaded", "skill-a"], ["skill.outcome", "skill-a"], ["skill.loaded", "skill-b"]]);
  expect(all.events[1]).toMatchObject({ outcome: "succeeded", state: "observed", source: "quartermaster" });
  const one: any = await (await get(svc, "/read/skill-events?skill=skill-b", READ)).json();
  expect(one.events).toHaveLength(1);
  expect((await get(svc, "/read/skill-events", "wrong-token-wrong-token")).status).toBe(401);

  const access = createAccess({ token: FULL, readOnlyTokens: [READ] });
  const post = (t: string) => new Request("http://127.0.0.1:43190/events", { method: "POST", headers: { Host: "127.0.0.1:43190", Authorization: `Bearer ${t}` } });
  expect(access.checkWrite(post(READ))).toEqual({ ok: false, reason: "read_only" });
  expect(access.checkWrite(post(FULL))).toEqual({ ok: true });
  expect(access.check(post(READ)).ok).toBe(true); // it may read
  s.close();
});

test("a read-only token shorter than the minimum is not accepted at all", () => {
  const a = createAccess({ token: FULL, readOnlyTokens: ["short"] });
  expect(a.check(new Request("http://127.0.0.1/x", { headers: { Authorization: "Bearer short" } })).ok).toBe(false);
});
