import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { toEnvelopeForm } from "../adapters/shared/envelope-form";
import { SEMCONV_VERSION, STANDARD_MEASUREMENTS } from "../shared/vocabulary";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

test("an event of an unknown envelope version is refused and the refusal names its source", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-ver-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  const a = ingestBatch(s, [{ envelope_version: "99", producer_id: "p", producer_epoch: 1, seq: 1, source: "harness-z", machine_id: "machine-a", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: {} }]);
  expect(a.accepted).toBe(0);
  expect(a.refused[0]).toMatchObject({ source: "harness-z", refusal_reason: "unknown_version" });
  s.close();
});

test("a standard measurement carries its OpenTelemetry semantic conventions name and the conventions version", () => {
  const out: any = toEnvelopeForm({ type: "assistant_message", ts: "2026-11-27T10:00:00.000Z", session_id: "s1", seq: 1, payload: { usage: { input: 11, output: 22 } } }, "harness-a");
  expect(out.semconv_version).toBe(SEMCONV_VERSION);
  expect(out.payload.measurements).toEqual({ "gen_ai.usage.input_tokens": 11, "gen_ai.usage.output_tokens": 22 });
  expect(Object.values(STANDARD_MEASUREMENTS).every((n) => /^[a-z_]+(\.[a-z_]+)+$/.test(n))).toBe(true);
});

test("an event with no standard measurement carries no conventions version", () => {
  const out: any = toEnvelopeForm({ type: "turn_start", ts: "2026-11-27T10:00:00.000Z", session_id: "s1", seq: 2, payload: {} }, "harness-a");
  expect(out.semconv_version).toBeUndefined();
});
