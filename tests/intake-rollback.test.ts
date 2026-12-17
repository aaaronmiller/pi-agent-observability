// A batch is one transaction (2026-12-16). When it fails part of the way through, nothing of it stays in the store, the sender is
// answered with an error and keeps every event, and the same batch sent again is taken whole. The intake's own sequence must not
// keep the numbers that the removed rows had taken, or its next own event leaves a hole that reads as a missing event.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-rollback-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const good = (o: Record<string, unknown> = {}) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: "producer-a", producer_epoch: 1, seq: 1, source: "harness-a",
  machine_id: "machine-a", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: {}, ...o,
});
const now = () => "2026-11-27T10:00:05.000Z";
// Stored, refused (and recorded as the intake's own risk event), stored, then the one the store fails on, then one never reached.
const batch = () => [good({ seq: 1 }), good({ seq: 2, envelope_version: "99" }), good({ seq: 3 }), good({ seq: 4, payload: { fails: true } }), good({ seq: 5 })];
const failing = (p: Record<string, unknown>) => { if (p.fails) throw new Error("the store failed here"); return p; };
const ownEvents = (s: ReturnType<typeof fresh>) => (s.db.query("SELECT seq, name FROM events WHERE producer_id = 'events-intake' ORDER BY seq").all() as { seq: number; name: string }[]).map((r) => `${r.seq} ${r.name}`);

test("a batch that fails part of the way through leaves nothing in the store and tells the live stream nothing", () => {
  const s = fresh();
  let heard = 0;
  expect(() => ingestBatch(s, batch(), { now, redact: failing, onStored: () => { heard++; } })).toThrow("the store failed here");
  expect(s.countEvents()).toBe(0); // not the two events before the failure, and not the refusal's own risk event
  expect(s.refusals()).toEqual([]);
  expect(heard).toBe(0);
});

test("the same batch sent again after a failure is taken whole, with nothing counted as a repeat", () => {
  const s = fresh();
  expect(() => ingestBatch(s, batch(), { now, redact: failing })).toThrow();
  const answer = ingestBatch(s, batch(), { now });
  expect(answer).toEqual({ accepted: 4, ignored: 0, refused: [{ index: 1, source: "harness-a", refusal_reason: "unknown_version" }] });
  expect(s.refusals().length).toBe(1);
});

test("the intake's own sequence has no hole after a failed batch", () => {
  const s = fresh();
  expect(() => ingestBatch(s, batch(), { now, redact: failing })).toThrow();
  expect(() => ingestBatch(s, batch(), { now, redact: failing })).toThrow();
  ingestBatch(s, batch(), { now });
  // The batch that was stored gave the intake two own events (the refusal, and the gap the refused event left in its producer's
  // sequence). They are the first two of the intake's sequence: the numbers the two failed batches had taken were given back.
  expect(ownEvents(s)).toEqual(["0 event.refused", "1 gap.found"]);
});
