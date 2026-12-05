// Finding 12: this component's answers against the consumers' own adapters (copied verbatim, see
// tests/fixtures/consumers/SOURCE.md). The events contract is the authority. Where a consumer departs from it the test
// pins the difference, so it fails and points at docs/interface-differences.md the day either side changes.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { createReadService } from "../apps/observability/read-interface/service";
import { ENVELOPE_VERSION } from "../shared/envelope";
import { EVENT_NAMES } from "../shared/vocabulary";
import { EventsReadAdapter } from "./fixtures/consumers/telemetry/src/events/adapter";
import { adaptStore, contractStore } from "./fixtures/consumers/views/readers/events-adapter";
import { toolCalls } from "./fixtures/consumers/views/readers/tool-calls";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const TOKEN = "consumer-token-1234567890";
const NOW = Date.parse("2026-11-27T10:05:00.000Z");
let n = 0;
const ev = (name: string, at: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: "p1", producer_epoch: 1, seq: ++n, source: "harness-a", machine_id: "machine-a",
  occurred_at: at, kind: "discovery", name, session_id: "s1", payload, ...extra,
});
function world() {
  const d = mkdtempSync(join(tmpdir(), "obs-consumers-")); roots.push(d);
  const store = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(store, [
    ev("model.call", "2026-11-27T10:00:00.000Z", { call_id: "c1", attempt_id: "att-1", usage: { total_tokens: 120 } }, { task_id: "t1" }),
    ev("model.call", "2026-11-27T10:01:00.000Z", { call_id: "c2", attempt_id: "att-2" }, { task_id: "t1" }),
    ev("tool.start", "2026-11-27T10:02:00.000Z", { tool_call_id: "tc1", tool_name: "bash" }),
    ev("tool.end", "2026-11-27T10:02:01.000Z", { tool_call_id: "tc1", tool_name: "bash", tool_outcome: "succeeded" }),
  ]);
  const svc = createReadService({ store: () => store, token: TOKEN, now: () => NOW });
  const ask = async (question: string, params: Record<string, string> = {}) => {
    const q = new URLSearchParams(params).toString();
    const r = svc.handle(new Request(`http://127.0.0.1/read/${question}${q ? `?${q}` : ""}`, { headers: { Host: "127.0.0.1", Authorization: `Bearer ${TOKEN}` } }));
    return (await r).json();
  };
  return { store, ask };
}

test("telemetry: the calls answer for a task is usable by its adapter (tokens as a Reading, attempt identities)", async () => {
  const { ask } = world();
  const a = await new EventsReadAdapter(ask as any).taskCalls("t1");
  expect(a.state).not.toBe("unavailable");
  expect(a.data?.attempt_ids.sort()).toEqual(["att-1", "att-2"]);
  expect(a.data?.calls).toEqual(expect.arrayContaining([{ tokens: 120 }, { tokens: null }]));
});

test("calls rows carry the contract's fields", async () => {
  const { ask } = world();
  const a: any = await ask("calls", { task: "t1" });
  for (const row of a.calls) {
    for (const f of ["call_id", "call_sources", "session_id", "task_id", "attempt_id", "tokens", "provider", "status", "latency", "cost", "read_at"]) expect(f in row, f).toBe(true);
    expect(["observed", "unavailable"]).toContain(row.tokens.state);
  }
  const one: any = await ask("calls", { attempt: "att-2" });
  expect(one.calls.map((r: any) => r.call_id)).toEqual(["c2"]);
});

test("views: this component's events read in the views' form, and the tool fields the contract names are tool_call_id and tool_name", () => {
  const { store } = world();
  const adapted = adaptStore({ read: async () => store.allEvents() as any });
  return adapted.read("events").then((events: any) => {
    expect(events.length).toBe(4);
    expect(events.every((e: any) => Number.isFinite(e.time))).toBe(true);
    // KNOWN DIFFERENCE (docs/interface-differences.md, D-1): views reads `call` and `tool`, the contract has `tool_call_id` and `tool_name`.
    const calls = toolCalls(events, "s1");
    expect(calls.map((c) => [c.call, c.tool])).toEqual([["", ""]]);
  });
});

test("views: gaps answer carries from and to alongside missing_from and missing_to, matching adaptStore", async () => {
  const { store, ask } = world();
  const prev = n;
  ingestBatch(store, [ev("heartbeat", "2026-11-27T10:03:00.000Z", {}, { seq: prev + 3 })]);
  n = prev + 3;
  const g: any = await ask("gaps");
  expect(g.gaps).toHaveLength(1);
  expect(g.gaps[0]).toMatchObject({ producer_id: "p1", producer_epoch: 1, from: prev + 1, to: prev + 2, missing_from: prev + 1, missing_to: prev + 2 });
  const rows = await adaptStore({ read: async () => g.gaps }).read("gaps");
  expect(rows).toEqual([{ producer: "p1", epoch: 1, from: prev + 1, to: prev + 2 }]);
});

test("views: events, after and gaps are now offered; D-3 remaining (no agent.figures) and D-4 (proposals, reviews, settings) stay pinned", async () => {
  const { ask } = world();
  const evs: any = await ask("events");
  expect(evs.question).toBe("events");
  expect(evs.events.length).toBe(4);
  const after: any = await ask("after", { producer_id: "p1", producer_epoch: "1", seq: String(evs.events[1].seq) });
  expect(after.question).toBe("after");
  expect(after.events.length).toBe(2);
  const gaps: any = await ask("gaps");
  expect(gaps.question).toBe("gaps");
  expect(Array.isArray(gaps.gaps)).toBe(true);
  for (const q of ["proposals", "reviews", "settings"]) expect(((await ask(q)) as any).error).toBe("unknown question");
  // the adapter's contractStore now asks the real interface for events, after and gaps; only the questions this component does not offer stay held
  await expect(contractStore(async () => ({})).read("events")).rejects.toThrow("without its events list");
  await expect(contractStore(async () => ({})).read("proposals")).rejects.toThrow("offers no proposals question");
  const real = contractStore(async (q, args) => ask(q, Object.fromEntries(Object.entries(args ?? {}).map(([k, v]) => [k, String(v)]))));
  expect(((await real.read("events")) as any[]).length).toBe(4);
  expect(((await real.read("after", { producer: "p1", epoch: 1, sequence: evs.events[1].seq })) as any[]).length).toBe(2);
  expect(EVENT_NAMES.some((e) => e.name === "agent.figures")).toBe(false);
  expect(EVENT_NAMES.some((e) => e.name === "status_header.figures")).toBe(true);
});
