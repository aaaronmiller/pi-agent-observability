import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { deliverAlerts } from "../apps/observability/watchdog/deliver";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), "obs-dl-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  s.insertAlert({ alert_id: "a-1", rule: "agent_failed", subject: "session-1", raised_at: "2026-11-27T10:00:00.000Z", delivery_state: "pending", delivered_at: null });
  return s;
};
const now = () => "2026-11-27T10:01:00.000Z";
function intake(up: boolean) {
  const got: any[] = [];
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { got.push(await req.json()); return up ? new Response("{}") : new Response("no", { status: 503 }); } });
  return { srv, got, url: `http://127.0.0.1:${srv.port}/intake` };
}

describe("alert delivery", () => {
  test("with the intake up, a raised alert moves to delivered with a delivery time", async () => {
    const s = fresh(); const i = intake(true);
    try { await deliverAlerts(s, i.url, now); } finally { i.srv.stop(true); }
    expect(s.alerts()[0]).toMatchObject({ delivery_state: "delivered", delivered_at: now() });
    expect(i.got[0]).toMatchObject({ rule: "agent_failed", subject: "session-1", kind: "risk" });
  });
  test("with the intake down, the alert is not_delivered, still answered by the alerts list, and a later retry delivers it", async () => {
    const s = fresh(); const down = intake(false);
    try { await deliverAlerts(s, down.url, now); } finally { down.srv.stop(true); }
    expect(s.alerts()).toHaveLength(1);
    expect(s.alerts()[0].delivery_state).toBe("not_delivered");
    const up = intake(true);
    try { await deliverAlerts(s, up.url, now); } finally { up.srv.stop(true); }
    expect(s.alerts()[0].delivery_state).toBe("delivered");
  });
  test("an unreachable address and an unset address both leave the alert not_delivered, never dropped", async () => {
    const s = fresh();
    await deliverAlerts(s, "http://127.0.0.1:1/intake", now);
    expect(s.alerts()[0].delivery_state).toBe("not_delivered");
    await deliverAlerts(s, null, now);
    expect(s.alerts()).toHaveLength(1);
    expect(s.alerts()[0].delivery_state).toBe("not_delivered");
  });
});
