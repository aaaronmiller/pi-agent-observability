import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveSession, openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { agentFiguresAnswer } from "../apps/observability/read-interface/answers";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
let n = 0;
const ev = (session: string, name: string, payload: Record<string, unknown>, at = "2026-11-27T11:59:00.000Z") => ({
  envelope_version: ENVELOPE_VERSION, producer_id: `p-${session}`, producer_epoch: 1, seq: ++n, source: "harness-a", machine_id: "machine-a", harness: "harness-a",
  session_id: session, occurred_at: at, kind: "discovery", name, payload,
});
const declared = (session: string, fields: Record<string, number>, state = "parsed") => ev(session, "status_header.figures", {
  header_state: state, form_version: "1", reply_locator: "replies#1",
  fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { value: v, state: "observed", observed_at: "2026-11-27T11:59:00.000Z" }])),
});
const ctx = { nowMs: Date.parse("2026-11-27T12:00:00.000Z"), staleSeconds: () => 300 };

test("an agent with the header shows its declared figures; one without is reported as lacking it with its measured figures still shown; a differing tokens per second is conflicting", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-dm-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(s, [
    declared("with-header", { context_window_size: 200000, tokens_used: 500 }),
    ev("no-header", "heartbeat", { tokens_used: 700, context_in_use: 10 }),
    ev("differs", "heartbeat", { tokens_per_second: 40 }),
    declared("differs", { tokens_per_second: 90 }),
  ]);
  const a: any = agentFiguresAnswer(s, "with-header", ctx);
  expect(a.readings.find((r: any) => r.measure === "context_window_size")).toMatchObject({ value: 200000, basis: "declared", state: "observed" });
  expect(a.header).toMatchObject({ header_state: "parsed", lacks_header: false });
  const b: any = agentFiguresAnswer(s, "no-header", ctx);
  expect(b.header).toMatchObject({ header_state: "absent", lacks_header: true });
  expect(b.readings.find((r: any) => r.measure === "tokens_used")).toMatchObject({ value: 700, basis: "measured" });
  const c: any = agentFiguresAnswer(s, "differs", ctx);
  expect(c.readings.find((r: any) => r.measure === "tokens_per_second")).toMatchObject({ state: "conflicting", value: 40, last_known_value: 90, basis: "measured" });
  s.close();
});

test("the session row records the latest header outcome as header_seen", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-dm-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(s, [declared("h1", { tokens_used: 1 }, "malformed"), ev("h2", "heartbeat", {})]);
  expect(deriveSession(s.allEvents(), "h1")!.header_seen).toBe("malformed");
  expect(deriveSession(s.allEvents(), "h2")!.header_seen).toBe("unavailable");
  s.close();
});
