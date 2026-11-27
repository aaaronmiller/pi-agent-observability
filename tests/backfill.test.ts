import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { backfillSession } from "../apps/observability/readers/backfill";
import { coverageAnswer } from "../apps/observability/read-interface/answers";

const log = readFileSync(join(import.meta.dir, "fixtures/sessions/pi-log.jsonl"), "utf8");
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-bf-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
const O = { session_id: "sess-bf", machine_id: "machine-a", harness: "pi" };
const now = () => "2026-11-27T12:00:00.000Z";

test("a session with no adapter is rebuilt from its log: rebuilt true, a locator, no transcript text, no folder", () => {
  const s = fresh();
  const r = backfillSession(s, log, O, now);
  expect(r.added).toBeGreaterThan(5);
  const ev = s.allEvents().filter((e) => e.source === "backfill");
  expect(ev.length).toBe(r.added);
  for (const e of ev) { expect(e.rebuilt).toBe(true); expect(e.locator).toMatch(/^pi:sess-bf#\d+$/); }
  const all = JSON.stringify(s.allEvents());
  for (const t of ["fixture backfill prompt text", "fixture backfill reply text", "fixture backfill command", "fixture backfill result text", "second reply", "fixture-folder"]) expect(all).not.toContain(t);
  expect(ev.map((e) => e.name)).toEqual(["session.start", "model.change", "message.user", "tool.start", "model.call", "tool.end", "model.call"]);
  expect(ev.find((e) => e.name === "tool.end")!.payload).toMatchObject({ tool_call_id: "c1", tool_outcome: "succeeded" });
  s.close();
});

test("a second run adds zero events, and no rebuilt event collides with a captured one", () => {
  const s = fresh();
  ingestBatch(s, [{ envelope_version: "1", producer_id: "pi-extension", producer_epoch: 1, seq: 0, source: "pi", machine_id: "machine-a", session_id: "sess-bf", occurred_at: "2026-11-27T09:00:00.000Z", kind: "discovery", name: "session.start", payload: {} }]);
  const first = backfillSession(s, log, O, now);
  const before = s.countEvents();
  const second = backfillSession(s, log, O, now);
  expect(second.added).toBe(0);
  expect(s.countEvents()).toBe(before);
  expect(s.allEvents().filter((e) => e.producer_id === "pi-extension")).toHaveLength(1);
  expect(first.added).toBeGreaterThan(0);
  s.close();
});

test("a part of the session the log does not hold stays a recorded gap, once", () => {
  const s = fresh();
  expect(backfillSession(s, log, O, now).gaps).toBe(1);
  backfillSession(s, log, O, now);
  const gaps = s.allEvents().filter((e) => e.name === "gap.found" && (e.payload as any).origin === "backfill");
  expect(gaps).toHaveLength(1);
  expect(gaps[0].payload).toMatchObject({ session_id: "sess-bf", position: 6, reason: "log line could not be read" });
  s.close();
});
