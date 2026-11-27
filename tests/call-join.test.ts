import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { readGateway } from "../apps/observability/readers/gateway";
import { callRows } from "../apps/observability/readers/call-join";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-cj-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
const now = () => "2026-11-27T10:01:00.000Z";
const gw = (id: string, served = "model-a", servedEffort = "high") => ({ call_id: id, requested_model: "model-a", requested_effort: "high", served_model: served, served_effort: servedEffort, provider: "provider-a", status: "ok", latency_ms: 500, tokens: { input: 5, output: 5 }, cost: 0.001, at: "2026-11-27T10:00:00.000Z" });
let n = 0;
const harness = (payload: Record<string, unknown>) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: "producer-h", producer_epoch: 1, seq: ++n, source: "harness-a", machine_id: "machine-a", harness: "harness-a",
  session_id: "session-1", occurred_at: "2026-11-27T10:00:00.500Z", kind: "discovery", name: "model.call", payload,
});

describe("call join", () => {
  test("one call seen by the harness and the gateway is one row with call_sources both", () => {
    const s = fresh();
    readGateway(s, { read: () => [gw("gw-1")] }, now);
    ingestBatch(s, [harness({ call_id: "gw-1", requested_model: "model-a", requested_effort: "high" })], { now });
    const rows = callRows(s, now);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ call_id: "gw-1", call_sources: "both", session_id: "session-1" });
  });
  test("a call seen by one source only is kept and marked single-source; a harness-only call gets a local identity", () => {
    const s = fresh();
    readGateway(s, { read: () => [gw("gw-2")] }, now);
    ingestBatch(s, [harness({ requested_model: "model-a" })], { now });
    const rows = callRows(s, now).sort((a, b) => a.call_id.localeCompare(b.call_id));
    expect(rows.map((r) => r.call_sources).sort()).toEqual(["gateway", "harness"]);
    expect(rows.find((r) => r.call_sources === "harness")!.call_id.startsWith("local:")).toBe(true);
  });
  test("requested and served model and effort carry source and read time; when they differ the row is rebuilt from the gateway record", () => {
    const s = fresh();
    readGateway(s, { read: () => [gw("gw-3", "model-b", "medium")] }, now);
    ingestBatch(s, [harness({ call_id: "gw-3", requested_model: "model-a", served_model: "model-a", served_effort: "high" })], { now });
    const row: any = callRows(s, now)[0];
    expect(row.served_model).toMatchObject({ value: "model-b", source: "gateway" });
    expect(row.served_effort.value).toBe("medium");
    expect(row.served_model.observed_at).toBe("2026-11-27T10:00:00.000Z");
    expect(row.rebuilt_from_gateway).toBe(true);
  });
  test("a harness-only call shows served model from the harness with its source", () => {
    const s = fresh();
    ingestBatch(s, [harness({ served_model: "model-a" })], { now });
    const row: any = callRows(s, now)[0];
    expect(row.served_model).toMatchObject({ value: "model-a", source: "harness-a" });
    expect(row.served_effort.state).toBe("unavailable");
  });
});
