import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { createReadService } from "../apps/observability/read-interface/service";
import { runReadCommand } from "../apps/observability/read-interface/command";
import { ENVELOPE_VERSION } from "../shared/envelope";

const secrets = JSON.parse(await Bun.file(join(import.meta.dir, "fixtures/secrets.json")).text());
const roots: string[] = [];
const dirFor = () => { const d = mkdtempSync(join(tmpdir(), "obs-rc-")); roots.push(d); return join(d, "state", "events.sqlite"); };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const NOW = Date.parse("2026-11-27T10:05:00.000Z");

function seeded() {
  const path = dirFor();
  const s = openEventStore(path);
  ingestBatch(s, [{ envelope_version: ENVELOPE_VERSION, producer_id: "producer-a", producer_epoch: 1, seq: 1, source: "harness-a", machine_id: "machine-a", occurred_at: "2026-11-27T10:04:30.000Z", kind: "discovery", name: "session.start", payload: { model: "model-a" }, session_id: "session-1" }], { now: () => "2026-11-27T10:04:31.000Z" });
  s.close();
  return path;
}

describe("read command", () => {
  test("prints the same answer as the service for one store, and exits 0", async () => {
    const path = seeded();
    const out = await runReadCommand(["session", "--session", "session-1", "--store", path], { now: () => NOW });
    expect(out.code).toBe(0);
    const store = openEventStore(path);
    const svc = createReadService({ store: () => store, token: secrets.token, now: () => NOW });
    const viaService: any = await svc.handle(new Request("http://127.0.0.1/read/session?session=session-1", { headers: { Authorization: `Bearer ${secrets.token}`, Host: "127.0.0.1" } })).json();
    store.close();
    expect(JSON.parse(out.stdout)).toEqual(viaService);
  });
  test("exits 2 on a refused question", async () => {
    const out = await runReadCommand(["nothing", "--store", seeded()], { now: () => NOW });
    expect(out.code).toBe(2);
  });
  test("exits 3 and prints unavailable with the reason when the store cannot be reached", async () => {
    const out = await runReadCommand(["alerts", "--store", "/nonexistent-folder/deeper/events.sqlite"], { now: () => NOW });
    expect(out.code).toBe(3);
    expect(JSON.parse(out.stdout)).toMatchObject({ state: "unavailable" });
  });
  test("no output holds a token", async () => {
    const out = await runReadCommand(["alerts", "--store", seeded()], { now: () => NOW, env: { OBS_AUTH_TOKEN: secrets.token } });
    expect(out.stdout).not.toContain(secrets.token);
  });
});
