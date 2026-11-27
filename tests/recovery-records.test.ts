import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { readRecovery, type RecoverySource } from "../apps/observability/readers/projects";
import { coverageAnswer } from "../apps/observability/read-interface/answers";

const fx = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/recovery/records.json"), "utf8"));
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-rec-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
const now = () => "2026-11-27T10:00:00.000Z";
const src: RecoverySource = { id: "recovery", read: () => fx.records };

test("a recovery record and a restart record are stored as recovery events at their own times, once", () => {
  const s = fresh();
  expect(readRecovery(s, src, now)).toEqual({ stored: 2, unavailable: false });
  expect(readRecovery(s, src, now).stored).toBe(0);
  const ev = s.allEvents().filter((e) => e.source === "recovery");
  expect(ev.map((e) => [e.kind, e.occurred_at, e.machine_id])).toEqual([
    ["recovery", "2026-11-27T09:00:00.000Z", "machine-a"],
    ["recovery", "2026-11-27T09:30:00.000Z", "machine-a"],
  ]);
  expect(ev.map((e) => e.name)).toEqual(["recovery.record", "recovery.restart"]);
});

test("with Recovery unavailable the history answers unavailable, with the reason, and no event is invented", () => {
  const s = fresh();
  const down: RecoverySource = { id: "recovery", read: () => { throw new Error("recovery records not readable"); } };
  expect(readRecovery(s, down, now)).toEqual({ stored: 0, unavailable: true });
  expect(s.allEvents().some((e) => e.source === "recovery")).toBe(false);
  const c: any = coverageAnswer(s, { nowMs: Date.parse("2026-11-27T10:01:00.000Z"), staleSeconds: () => 300 });
  expect(c.unavailable_sources).toEqual([expect.objectContaining({ source: "recovery", reason: "recovery records not readable" })]);
});
