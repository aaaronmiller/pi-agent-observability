import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { readFleet, type FleetRecord } from "../apps/observability/readers/projects";
import { utilizationAnswer } from "../apps/observability/read-interface/answers";

const fx = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/fleet/records.json"), "utf8")) as { records: FleetRecord[]; sample_interval_seconds: number };
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-fleet-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
const at = (s: string) => Date.parse(s);
const ctx = (nowMs: number) => ({ nowMs, staleSeconds: () => fx.sample_interval_seconds * 2 });

test("load readings, job states and run records for two machines are stored as discovery events with their source; a second read adds nothing", () => {
  const s = fresh();
  const src = { id: "fleet", read: () => fx.records };
  expect(readFleet(s, src, () => "2026-11-27T10:00:10.000Z")).toEqual({ stored: 4, unavailable: false });
  expect(readFleet(s, src, () => "2026-11-27T10:00:11.000Z").stored).toBe(0);
  const st = s.allEvents().filter((e) => e.source === "fleet");
  expect(st.every((e) => e.kind === "discovery")).toBe(true);
  expect(st.map((e) => e.name).sort()).toEqual(["host.reading", "host.reading", "job.state", "run.outcome"]);
  expect(new Set(st.map((e) => e.machine_id))).toEqual(new Set(["machine-a", "machine-b"]));
  s.close();
});

test("a reading older than twice its sample interval is stale; fresh ones are observed", () => {
  const s = fresh();
  readFleet(s, { id: "fleet", read: () => fx.records }, () => "2026-11-27T10:00:10.000Z");
  const fresh1 = utilizationAnswer(s, ctx(at("2026-11-27T10:01:00.000Z"))).readings;
  expect(fresh1.map((r) => r.state)).toEqual(["observed", "observed"]);
  const old = utilizationAnswer(s, ctx(at("2026-11-27T10:05:00.000Z"))).readings;
  expect(old.map((r) => r.state)).toEqual(["stale", "stale"]);
  expect(old[0].last_known_value).toBe(0.4);
  s.close();
});

test("with Fleet's readings stopped the machine reads unavailable, never idle", () => {
  const s = fresh();
  readFleet(s, { id: "fleet", read: () => fx.records }, () => "2026-11-27T10:00:10.000Z");
  const r = readFleet(s, { id: "fleet", read: () => { throw new Error("feed not reachable"); } }, () => "2026-11-27T10:03:00.000Z");
  expect(r).toEqual({ stored: 0, unavailable: true });
  const out = utilizationAnswer(s, ctx(at("2026-11-27T10:03:01.000Z"))).readings;
  expect(out.map((x) => [x.state, x.value])).toEqual([["unavailable", null], ["unavailable", null]]);
  expect(out.some((x) => x.value === 0)).toBe(false);
  s.close();
});
