import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { createReadService } from "../apps/observability/read-interface/service";
import { ENVELOPE_VERSION } from "../shared/envelope";

const fx = JSON.parse(await Bun.file(join(import.meta.dir, "fixtures/stores/utilization.json")).text());
const secrets = JSON.parse(await Bun.file(join(import.meta.dir, "fixtures/secrets.json")).text());
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const NOW = Date.parse("2026-11-27T10:05:00.000Z");

function seeded() {
  const d = mkdtempSync(join(tmpdir(), "obs-ut-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(s, fx.events.map((e: any) => ({ envelope_version: ENVELOPE_VERSION, producer_id: "producer-a", producer_epoch: 1, kind: "discovery", ...e })), { now: () => "2026-11-27T10:04:40.000Z" });
  for (const a of fx.alerts) s.insertAlert({ ...a, delivery_state: "pending", delivered_at: null });
  return s;
}
const ask = async (q: string) => {
  const s = seeded();
  const svc = createReadService({ store: () => s, token: secrets.token, now: () => NOW });
  return (await svc.handle(new Request(`http://127.0.0.1/read/${q}`, { headers: { Authorization: `Bearer ${secrets.token}`, Host: "127.0.0.1" } })).json()) as any;
};

describe("utilization, outcomes and stalled agents", () => {
  test("utilization gives the latest load of each machine with its observation time", async () => {
    const j = await ask("utilization");
    const byMachine = Object.fromEntries(j.readings.map((r: any) => [r.subject, r]));
    expect(byMachine["machine-a"]).toMatchObject({ measure: "load", value: 0.6, observed_at: "2026-11-27T10:04:30.000Z", state: "observed" });
    expect(byMachine["machine-b"].value).toBe(0.1);
    expect(j.readings).toHaveLength(2);
  });
  test("outcomes give the three run outcomes", async () => {
    const j = await ask("outcomes");
    expect(j.readings.map((r: any) => [r.subject, r.value]).sort()).toEqual([["session-1", "succeeded"], ["session-2", "failed"], ["session-3", "succeeded"]]);
    for (const r of j.readings) expect(r.observed_at).toMatch(/^2026-11-27T/);
  });
  test("stalled gives the one stalled agent with the time it was raised", async () => {
    const j = await ask("stalled");
    expect(j.readings).toHaveLength(1);
    expect(j.readings[0]).toMatchObject({ subject: "session-9", measure: "agent_silent", observed_at: "2026-11-27T10:04:00.000Z" });
  });
});
