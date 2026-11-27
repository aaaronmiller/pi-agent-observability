import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-intake-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const good = (o: Record<string, unknown> = {}) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: "producer-a", producer_epoch: 1, seq: 1, source: "harness-a",
  machine_id: "machine-a", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: {}, ...o,
});
const now = () => "2026-11-27T10:00:05.000Z";

describe("intake answer", () => {
  test("answers accepted, ignored and refused with index, source and reason", () => {
    const s = fresh();
    const r = ingestBatch(s, [good(), good(), good({ seq: 2, envelope_version: "99" }), good({ seq: 3 })], { now });
    expect(r.accepted).toBe(2);
    expect(r.ignored).toBe(1);
    expect(r.refused).toEqual([{ index: 2, source: "harness-a", refusal_reason: "unknown_version" }]);
  });

  test("a repeat is ignored, never refused", () => {
    const s = fresh();
    ingestBatch(s, [good()], { now });
    const r = ingestBatch(s, [good()], { now });
    expect(r.ignored).toBe(1);
    expect(r.refused).toEqual([]);
  });

  test("an event with no seq is refused as invalid_event and never taken as 0", () => {
    const s = fresh();
    const e: Record<string, unknown> = good();
    delete e.seq;
    const r = ingestBatch(s, [e], { now });
    expect(r.refused[0].refusal_reason).toBe("invalid_event");
    expect(s.allEvents().filter((x) => x.producer_id === "producer-a")).toHaveLength(0);
  });

  test("every refusal is also stored as a risk event and a refusal row", () => {
    const s = fresh();
    ingestBatch(s, [good({ envelope_version: "99" })], { now });
    expect(s.refusals()).toHaveLength(1);
    const risk = s.allEvents().filter((x) => x.kind === "risk" && x.name === "event.refused");
    expect(risk).toHaveLength(1);
    expect(risk[0].payload).toMatchObject({ source: "harness-a", refusal_reason: "unknown_version" });
  });

  test("received_at is set by the intake, not by the producer", () => {
    const s = fresh();
    ingestBatch(s, [{ ...good(), received_at: "1999-01-01T00:00:00Z" }], { now });
    // a producer-set received_at is an unknown field and is refused
    expect(s.countEvents()).toBe(1); // the refusal risk event only
    ingestBatch(s, [good()], { now });
    expect(s.allEvents().find((x) => x.producer_id === "producer-a")?.received_at).toBe(now());
  });

  test("an unknown kind is stored and counted, not refused", () => {
    const s = fresh();
    const r = ingestBatch(s, [good({ kind: "mystery" }), good({ kind: "mystery", seq: 2 })], { now });
    expect(r.accepted).toBe(2);
    expect(s.unknownKinds()[0]).toMatchObject({ kind_given: "mystery", count: 2 });
  });

  test("hostile batches are bounded", () => {
    const s = fresh();
    expect(() => ingestBatch(s, { not: "a list" } as any, { now })).toThrow();
    expect(() => ingestBatch(s, new Array(501).fill(good()), { now })).toThrow();
  });

  test("intake risk events do not collide across restarts of the intake", () => {
    const s = fresh();
    ingestBatch(s, [good({ envelope_version: "99" })], { now });
    ingestBatch(s, [good({ envelope_version: "98" })], { now });
    expect(s.allEvents().filter((x) => x.name === "event.refused")).toHaveLength(2);
  });
});
