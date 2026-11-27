import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { SOURCE_TYPES, parseSourceList, registerSource } from "../apps/observability/sources";
import { loadSettings } from "../apps/observability/settings";
import { writeFileSync } from "node:fs";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-src-")); roots.push(d); return d; };
const list = [
  { source: "session-1", type: "session" }, { source: "harness-a", type: "harness", interval_seconds: 60 },
  { source: "gateway", type: "gateway" }, { source: "machine-a", type: "machine" },
];
let n = 0;
const ev = (source: string) => ({ envelope_version: ENVELOPE_VERSION, producer_id: `p-${source}`, producer_epoch: 1, seq: ++n, source, machine_id: "machine-a", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: {} });

test("the list has one entry per source, each typed session, harness, gateway or machine; any other type is refused", () => {
  expect([...SOURCE_TYPES]).toEqual(["session", "harness", "gateway", "machine"]);
  expect(parseSourceList(list)).toEqual({ ok: true, entries: list });
  expect(parseSourceList([...list, { source: "harness-a", type: "harness" }]).ok).toBe(false); // twice
  expect(parseSourceList([{ source: "x", type: "printer" }]).ok).toBe(false);
  expect(() => registerSource(list as any, { source: "y", type: "printer" } as any)).toThrow("not a source type");
  expect(registerSource(list as any, { source: "new-harness", type: "harness" })).toHaveLength(5);
});

test("a settings file with a source of another type is refused as a whole", () => {
  const f = join(dir(), "s.json");
  writeFileSync(f, JSON.stringify({ source_list: [{ source: "x", type: "printer" }] }));
  expect(loadSettings({ env: {}, file: f }).ok).toBe(false);
});

test("the source of every stored event is on the list; one that is not is refused and nothing is stored for it", () => {
  const s = openEventStore(join(dir(), "state", "events.sqlite"));
  const a = ingestBatch(s, [ev("harness-a"), ev("gateway"), ev("unlisted")], { sources: list as any, now: () => "2026-11-27T10:00:01.000Z" });
  expect(a.accepted).toBe(2);
  expect(a.refused).toEqual([{ index: 2, source: "unlisted", refusal_reason: "invalid_event" }]);
  const listed = new Set(list.map((x) => x.source));
  expect(s.allEvents().filter((e) => e.name === "heartbeat").every((e) => listed.has(e.source))).toBe(true);
  const refusal = s.allEvents().find((e) => e.name === "event.refused");
  expect((refusal!.payload as any).detail).toBe("source is not on the source list");
  s.close();
});

test("with no list configured every source that sends an event is accepted (provisional default)", () => {
  const s = openEventStore(join(dir(), "state", "events.sqlite"));
  expect(ingestBatch(s, [ev("anything")], { now: () => "2026-11-27T10:00:01.000Z" }).accepted).toBe(1);
  s.close();
});
