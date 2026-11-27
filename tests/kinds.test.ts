import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { toEnvelopeForm } from "../adapters/shared/envelope-form";
import { EVENT_NAMES, LEGACY_TYPES } from "../shared/vocabulary";
import { KINDS } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
let n = 0;
const ev = (kind: string, name: string, payload: Record<string, unknown> = {}) => ({
  envelope_version: "1", producer_id: "p", producer_epoch: 1, seq: ++n, source: "harness-a", machine_id: "machine-a",
  occurred_at: "2026-11-27T10:00:00.000Z", kind, name, payload,
});

test("one event of each of the seven kinds is stored with its name; the quota reading is a payload field of a discovery event; an unknown kind is kept, flagged and counted per source", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-kinds-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  const names = ["gate.passed", "steering.received", "recovery.recovered", "delegation.sent", "risk.noted", "discovery.found", "placement.changed"];
  const batch = [...KINDS.map((k, i) => ev(k, names[i])), ev("discovery", "quota.reading", { quota: { value: 40, state: "observed" } }), ev("surprise", "x.y"), ev("surprise", "x.z")];
  const a = ingestBatch(s, batch, { now: () => "2026-11-27T10:00:01.000Z" });
  expect(a).toMatchObject({ accepted: 10, ignored: 0, refused: [] });
  const stored = s.allEvents().filter((e) => e.source === "harness-a");
  expect(new Set(stored.map((e) => e.kind))).toEqual(new Set([...KINDS, "surprise"]));
  expect(stored.find((e) => e.name === "gate.passed")!.kind).toBe("gate");
  expect(stored.find((e) => e.name === "quota.reading")).toMatchObject({ kind: "discovery", payload: { quota: { value: 40, state: "observed" } } });
  expect(s.unknownKinds()).toEqual([expect.objectContaining({ source: "harness-a", kind_given: "surprise", count: 2 })]);
  s.close();
});

test("each of the sixteen current event types maps to one kind and one name, and the adapters send exactly that", () => {
  expect(Object.keys(LEGACY_TYPES).sort()).toEqual(["agent_end", "agent_start", "assistant_message", "branch_nav", "compaction", "custom", "error", "model_change", "session_shutdown", "session_start", "thinking", "tool_call", "tool_result", "turn_end", "turn_start", "user_message"]);
  const known = new Map(EVENT_NAMES.map((e) => [e.name, e.kind]));
  for (const [type, m] of Object.entries(LEGACY_TYPES)) {
    expect(KINDS as readonly string[]).toContain(m.kind);
    expect(known.get(m.name)).toBe(m.kind); // the name is in the vocabulary with the same kind
    const out: any = toEnvelopeForm({ type, ts: "2026-11-27T10:00:00.000Z", session_id: "s1", seq: 1, payload: {} }, "harness-a");
    expect({ kind: out.kind, name: out.name }).toEqual({ kind: m.kind, name: m.name });
  }
});
