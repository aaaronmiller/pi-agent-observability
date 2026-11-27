import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ENVELOPE_VERSION, type EnvelopeEvent } from "../shared/envelope";

const roots: string[] = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-store-")); roots.push(d); return join(d, "state", "events.sqlite"); };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const ev = (o: Partial<EnvelopeEvent> = {}): EnvelopeEvent => ({
  envelope_version: ENVELOPE_VERSION, producer_id: "producer-a", producer_epoch: 1, seq: 1, source: "harness-a",
  machine_id: "machine-a", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: { n: 1 }, rebuilt: false, ...o,
});

describe("event store", () => {
  test("is created in an owner-only folder with an owner-only file", () => {
    const p = fresh();
    const s = openEventStore(p);
    s.close();
    expect(statSync(join(p, "..")).mode & 0o777).toBe(0o700);
    expect(statSync(p).mode & 0o777).toBe(0o600);
  });

  test("a second delivery of one key is not stored and counts as ignored", () => {
    const s = openEventStore(fresh());
    expect(s.insert(ev(), "2026-11-27T10:00:01.000Z")).toBe("accepted");
    expect(s.insert(ev(), "2026-11-27T10:00:02.000Z")).toBe("ignored");
    expect(s.countEvents()).toBe(1);
    s.close();
  });

  test("a different event reusing a session and sequence pair is stored, not dropped", () => {
    const s = openEventStore(fresh());
    expect(s.insert(ev({ session_id: "session-1", seq: 7 }), "t")).toBe("accepted");
    expect(s.insert(ev({ producer_id: "producer-b", session_id: "session-1", seq: 7 }), "t")).toBe("accepted");
    expect(s.insert(ev({ producer_epoch: 2, session_id: "session-1", seq: 7 }), "t")).toBe("accepted");
    expect(s.countEvents()).toBe(3);
    s.close();
  });

  test("every Event field has a column and round-trips", () => {
    const s = openEventStore(fresh());
    const full = ev({ harness: "harness-a", session_id: "session-1", project_id: "project-a", task_id: "task-1", semconv_version: "x1", locator: "loc-1", rebuilt: true, payload: { a: [1, 2] } });
    s.insert(full, "2026-11-27T10:00:09.000Z");
    const [row] = s.allEvents();
    expect(row).toEqual({ ...full, received_at: "2026-11-27T10:00:09.000Z" });
    s.close();
  });

  test("refusals, unknown kinds and alerts have their own tables", () => {
    const s = openEventStore(fresh());
    s.recordRefusal({ source: "harness-a", refusal_reason: "unknown_version", envelope_version: "99", received_at: "t" });
    s.countUnknownKind("harness-a", "odd", "t1");
    s.countUnknownKind("harness-a", "odd", "t2");
    expect(s.refusals()).toHaveLength(1);
    expect(s.unknownKinds()).toEqual([{ source: "harness-a", kind_given: "odd", count: 2, first_at: "t1", last_at: "t2" }]);
    s.close();
  });

  test("a store path that is a link is refused", () => {
    const p = fresh();
    mkdirSync(join(p, ".."), { recursive: true, mode: 0o700 });
    symlinkSync(join(p, "..", "elsewhere.sqlite"), p);
    expect(() => openEventStore(p)).toThrow();
  });
});
