import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { toEnvelopeForm } from "../adapters/shared/envelope-form";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const HARNESSES = ["claude-code", "codex-cli", "hermes", "pi"];
const legacy = (h: string, i: number) => ({ type: "session_start", ts: "2026-11-27T10:00:00.000Z", session_id: `session-${h}`, payload: { reason: "startup" }, seq: i, producer_id: `producer-${h}`, producer_epoch: 1, machine_id: "machine-a" });

function run(sendTo: (h: string) => "intake" | "side") {
  const d = mkdtempSync(join(tmpdir(), "obs-one-")); roots.push(d);
  const store = openEventStore(join(d, "state", "events.sqlite"));
  const side: any[] = [];
  HARNESSES.forEach((h, i) => {
    const e = toEnvelopeForm(legacy(h, i + 1) as any, h);
    if (sendTo(h) === "intake") ingestBatch(store, [e], { now: () => "2026-11-27T10:00:01.000Z" }); else side.push(e);
  });
  const tables = (store.db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((r) => r.name);
  return { store, side, tables };
}

describe("one intake, one table, one form", () => {
  test("against a stand-in that sends one adapter to a separate route, the check fails", () => {
    const { store, side } = run((h) => (h === "hermes" ? "side" : "intake"));
    expect(side.length === 0 && store.countEvents() === HARNESSES.length).toBe(false);
  });
  test("against the code, events from all four reach one intake and one table, with no harness-named table", () => {
    const { store, side, tables } = run(() => "intake");
    expect(side).toHaveLength(0);
    expect(store.countEvents()).toBe(HARNESSES.length);
    expect(new Set(store.allEvents().map((e) => e.harness)).size).toBe(HARNESSES.length);
    for (const h of HARNESSES) expect(tables.some((t) => t.includes(h.replace("-", "_")))).toBe(false);
  });
});
