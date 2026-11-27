import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore, toolCallRecords } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { toEnvelopeForm } from "../adapters/shared/envelope-form";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
let n = 0;
const L = (type: string, payload: any, at: string) => ({ type, ts: at, session_id: "s1", seq: ++n, payload, producer_id: "p", producer_epoch: 1, machine_id: "machine-a" });
const ARGS = "argument-body-of-the-fixture-call";
const RESULT = "result-body-of-the-fixture-call";

test("three tool calls, one failing: three records with start, end and outcome, one failed with its failure type; a call with no end is unknown; no argument or result body is stored", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-tc-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  const wire = [
    L("tool_call", { tool_call_id: "c1", tool_name: "read", args: { path: ARGS } }, "2026-11-27T10:00:00.000Z"),
    L("tool_result", { tool_call_id: "c1", tool_name: "read", content_text: RESULT, is_error: false }, "2026-11-27T10:00:01.000Z"),
    L("tool_call", { tool_call_id: "c2", tool_name: "bash", args: { command: ARGS } }, "2026-11-27T10:00:02.000Z"),
    L("tool_result", { tool_call_id: "c2", tool_name: "bash", content_text: RESULT, is_error: true }, "2026-11-27T10:00:05.000Z"),
    L("tool_call", { tool_call_id: "c3", tool_name: "edit", args: { path: ARGS } }, "2026-11-27T10:00:06.000Z"),
  ].map((e) => toEnvelopeForm(e, "harness-a"));
  expect(ingestBatch(s, wire).accepted).toBe(5);
  const recs = toolCallRecords(s.allEvents(), "s1");
  expect(recs).toEqual([
    { session_id: "s1", tool_call_id: "c1", tool_name: "read", started_at: "2026-11-27T10:00:00.000Z", ended_at: "2026-11-27T10:00:01.000Z", outcome: "succeeded", failure_type: null },
    { session_id: "s1", tool_call_id: "c2", tool_name: "bash", started_at: "2026-11-27T10:00:02.000Z", ended_at: "2026-11-27T10:00:05.000Z", outcome: "failed", failure_type: "error" },
    { session_id: "s1", tool_call_id: "c3", tool_name: "edit", started_at: "2026-11-27T10:00:06.000Z", ended_at: "unavailable", outcome: "unknown", failure_type: null },
  ]);
  const everything = JSON.stringify([recs, s.allEvents()]);
  expect(everything).not.toContain(ARGS);
  expect(everything).not.toContain(RESULT);
  s.close();
});

test("a call with an end and no start still gets a record, its start unavailable", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-tc-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(s, [toEnvelopeForm(L("tool_result", { tool_call_id: "c9", tool_name: "read", is_error: false }, "2026-11-27T10:00:01.000Z"), "harness-a")]);
  expect(toolCallRecords(s.allEvents(), "s1")[0]).toMatchObject({ tool_call_id: "c9", started_at: "unavailable", outcome: "succeeded" });
  s.close();
});
