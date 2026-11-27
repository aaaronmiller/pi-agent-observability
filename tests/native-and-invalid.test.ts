import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { readNative, type NativeSource } from "../apps/observability/readers/native";
import { coverageAnswer } from "../apps/observability/read-interface/answers";
import { ENVELOPE_VERSION } from "../shared/envelope";

const fx = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/native/measurements.json"), "utf8"));
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-nat-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
const now = () => "2026-11-27T10:01:00.000Z";
const ctx = { nowMs: Date.parse("2026-11-27T10:02:00.000Z"), staleSeconds: () => 300 };
const native: NativeSource = { id: "native-harness-a", semconv_version: fx.semconv_version, read: () => fx.measurements };
const hook = (seq: number) => ({ envelope_version: ENVELOPE_VERSION, producer_id: "producer-hook", producer_epoch: 1, seq, source: "hook-a", machine_id: "machine-a", harness: "harness-b", occurred_at: "2026-11-27T10:00:30.000Z", kind: "discovery", name: "heartbeat", payload: {} });

describe("native measurements and invalid sources", () => {
  test("native measurements are stored with the conventions version, beside a hook source's events", () => {
    const s = fresh();
    expect(readNative(s, native, now)).toEqual({ stored: 2, unavailable: false });
    ingestBatch(s, [hook(1)], { now });
    const nat = s.allEvents().filter((e) => e.source === "native-harness-a");
    expect(nat).toHaveLength(2);
    expect(nat.every((e) => e.semconv_version === "1.28.0")).toBe(true);
    expect(nat.map((e) => e.name)).toContain("gen_ai.client.token.usage");
    expect(s.allEvents().some((e) => e.source === "hook-a")).toBe(true);
  });
  test("reading the same measurements twice stores them once", () => {
    const s = fresh();
    readNative(s, native, now); readNative(s, native, now);
    expect(s.allEvents().filter((e) => e.source === "native-harness-a")).toHaveLength(2);
  });
  test("a source that sends invalid events is shown with its source and reason in the coverage answer", () => {
    const s = fresh();
    ingestBatch(s, [{ ...hook(1), source: "bad-source", machine_id: undefined }], { now });
    const c: any = coverageAnswer(s, ctx);
    expect(c.invalid_sources).toEqual([expect.objectContaining({ source: "bad-source", refusal_reason: "invalid_event", count: 1 })]);
  });
  test("an unavailable source is shown with its reason, and clears when it arrives again", () => {
    const s = fresh();
    expect(readNative(s, { ...native, read: () => { throw new Error("collector socket closed"); } }, now)).toEqual({ stored: 0, unavailable: true });
    let c: any = coverageAnswer(s, ctx);
    expect(c.unavailable_sources).toEqual([expect.objectContaining({ source: "native-harness-a", reason: "collector socket closed" })]);
    readNative(s, native, () => "2026-11-27T10:01:30.000Z");
    c = coverageAnswer(s, ctx);
    expect(c.unavailable_sources).toEqual([]);
  });
});
