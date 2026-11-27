import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { createReadService } from "../apps/observability/read-interface/service";
import { runReadCommand } from "../apps/observability/read-interface/command";
import { ENVELOPE_VERSION } from "../shared/envelope";

const fx = JSON.parse(await Bun.file(join(import.meta.dir, "fixtures/stores/tool-calls.json")).text());
const secrets = JSON.parse(await Bun.file(join(import.meta.dir, "fixtures/secrets.json")).text());
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const NOW = Date.parse("2026-11-27T10:05:00.000Z");

function seeded() {
  const d = mkdtempSync(join(tmpdir(), "obs-tr-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(s, fx.events.map((e: any) => ({ envelope_version: ENVELOPE_VERSION, producer_id: "producer-a", producer_epoch: 1, kind: "discovery", ...e })), { now: () => "2026-11-27T10:04:40.000Z" });
  return s;
}
const ask = async (qs: string) => {
  const svc = createReadService({ store: () => seeded(), token: secrets.token, now: () => NOW });
  return (await svc.handle(new Request(`http://127.0.0.1/read/tool-calls?${qs}`, { headers: { Authorization: `Bearer ${secrets.token}`, Host: "127.0.0.1" } })).json()) as any;
};

describe("tool report", () => {
  test("for a session, the total, the per-minute series and the failures by type equal the fixture", async () => {
    const r = await ask("session=session-1");
    const want = fx.expected_session_1;
    expect(r.total).toBe(want.total);
    expect(r.per_minute).toEqual(want.per_minute);
    expect(r.failures_by_type).toEqual(want.failures_by_type);
    expect(r.outcomes).toEqual(want.outcomes);
  });
  test("for a period, only calls inside it are counted", async () => {
    const r = await ask("session=session-1&from=2026-11-27T10:01:00.000Z&to=2026-11-27T10:02:00.000Z");
    const want = fx.expected_period_10_01;
    expect(r).toMatchObject({ total: want.total, per_minute: want.per_minute, failures_by_type: want.failures_by_type, outcomes: want.outcomes });
  });
  test("with no session the report covers every session, and a session with no calls reports zero, not unavailable", async () => {
    expect((await ask("")).total).toBe(7);
    expect((await ask("session=nobody")).total).toBe(0);
  });
  test("the command form gives the same answer", async () => {
    const d = mkdtempSync(join(tmpdir(), "obs-trc-")); roots.push(d);
    const path = join(d, "state", "events.sqlite");
    const s = openEventStore(path);
    ingestBatch(s, fx.events.map((e: any) => ({ envelope_version: ENVELOPE_VERSION, producer_id: "producer-a", producer_epoch: 1, kind: "discovery", ...e })), { now: () => "2026-11-27T10:04:40.000Z" });
    s.close();
    const out = await runReadCommand(["tool-calls", "--session", "session-1", "--store", path], { now: () => NOW });
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout).total).toBe(6);
  });
});
