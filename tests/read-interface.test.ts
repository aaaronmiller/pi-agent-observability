import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore, type EventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { createReadService, READ_INTERFACE_VERSION } from "../apps/observability/read-interface/service";
import { ENVELOPE_VERSION } from "../shared/envelope";

const secrets = JSON.parse(await Bun.file(join(import.meta.dir, "fixtures/secrets.json")).text());
const roots: string[] = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-ri-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const NOW = Date.parse("2026-11-27T10:05:00.000Z");
const ev = (o: Record<string, unknown>) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: "producer-a", producer_epoch: 1, seq: 1, source: "harness-a", machine_id: "machine-a",
  occurred_at: "2026-11-27T10:04:30.000Z", kind: "discovery", name: "heartbeat", payload: {}, session_id: "session-1", ...o,
});
const seeded = (): EventStore => {
  const s = fresh();
  ingestBatch(s, [
    ev({ seq: 1, name: "session.start", payload: { model: "model-a", provider: "provider-a", effort: "high", session_class: "headless" } }),
    ev({ seq: 2, name: "heartbeat" }),
  ], { now: () => "2026-11-27T10:04:31.000Z" });
  return s;
};
const svc = (store: () => EventStore) => createReadService({ store, token: secrets.token, now: () => NOW });
const get = (s: ReturnType<typeof svc>, path: string, headers: Record<string, string> = { Authorization: `Bearer ${secrets.token}`, Host: "127.0.0.1:43190" }) =>
  s.handle(new Request(`http://127.0.0.1:43190${path}`, { headers }));

describe("read interface", () => {
  test("every question answers with the interface version and Readings carrying state, source, observed_at", async () => {
    const s = svc(seeded);
    for (const q of ["/read/session?session=session-1", "/read/agent-figures?session=session-1", "/read/alerts", "/read/coverage", "/read/calls?session=session-1"]) {
      const r = await get(s, q);
      expect(r.status).toBe(200);
      const j: any = await r.json();
      expect(j.interface_version).toBe(READ_INTERFACE_VERSION);
      const readings: any[] = j.readings ?? [];
      for (const x of readings) {
        expect(["observed", "estimated", "stale", "unavailable", "conflicting"]).toContain(x.state);
        expect(typeof x.source).toBe("string");
        expect(typeof x.observed_at).toBe("string");
      }
    }
  }, 60_000);

  test("session state holds model, provider, effort as readings", async () => {
    const j: any = await (await get(svc(seeded), "/read/session?session=session-1")).json();
    const model = j.readings.find((x: any) => x.measure === "model");
    expect(model).toMatchObject({ value: "model-a", state: "observed", source: "harness-a" });
  });

  test("access is by request header only; a token in the address is refused", async () => {
    const s = svc(seeded);
    expect((await get(s, `/read/alerts?token=${secrets.token}`, { Host: "127.0.0.1:43190" })).status).toBe(401);
    expect((await get(s, `/read/alerts?token=${secrets.token}`)).status).toBe(400);
    expect((await get(s, "/read/alerts", { Host: "127.0.0.1:43190" })).status).toBe(401);
    expect((await get(s, "/read/alerts", { Authorization: "Bearer wrong", Host: "127.0.0.1:43190" })).status).toBe(401);
  });

  test("a Host header that is not loopback is refused", async () => {
    expect((await get(svc(seeded), "/read/alerts", { Authorization: `Bearer ${secrets.token}`, Host: "evil.example" })).status).toBe(403);
  });

  test("with the store unreachable every answer is unavailable with its reason, never zero or empty", async () => {
    const s = svc(() => { throw new Error("store offline"); });
    for (const q of ["/read/session?session=session-1", "/read/alerts", "/read/coverage", "/read/calls?session=session-1", "/read/agent-figures?session=session-1"]) {
      const r = await get(s, q);
      expect(r.status).toBe(200);
      const j: any = await r.json();
      expect(j.state).toBe("unavailable");
      expect(j.reason).toContain("store");
      expect(j.readings ?? []).toEqual([]);
    }
  });

  test("an unknown question is refused", async () => {
    expect((await get(svc(seeded), "/read/nothing")).status).toBe(404);
  });
});
