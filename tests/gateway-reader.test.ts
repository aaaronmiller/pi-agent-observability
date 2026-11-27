import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { readGateway, type GatewaySource } from "../apps/observability/readers/gateway";
import { callRows } from "../apps/observability/readers/call-join";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-gw-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
const records = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/gateway/calls.json"), "utf8"));
const up: GatewaySource = { read: () => records };
const down: GatewaySource = { read: () => { throw new Error("gateway not reachable"); } };
const now = () => "2026-11-27T10:01:00.000Z";

describe("gateway reader", () => {
  test("each call record becomes one discovery event marked as from the gateway, and one call row with call_sources gateway", () => {
    const s = fresh();
    expect(readGateway(s, up, now)).toEqual({ stored: 2, gap: false });
    const ev = s.allEvents().filter((e) => e.name === "gateway.call");
    expect(ev).toHaveLength(2);
    expect(ev.every((e) => e.kind === "discovery" && e.source === "gateway")).toBe(true);
    const rows = callRows(s, now);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.call_sources === "gateway")).toBe(true);
    expect(rows[0].call_id).toBe("gw-1");
    expect(rows[0].latency.value).toBe(820);
  });
  test("reading twice stores each call once", () => {
    const s = fresh();
    readGateway(s, up, now); readGateway(s, up, now);
    expect(s.allEvents().filter((e) => e.name === "gateway.call")).toHaveLength(2);
  });
  test("with the gateway unavailable the reader records a gap and harness calls show harness-only", () => {
    const s = fresh();
    expect(readGateway(s, down, now)).toEqual({ stored: 0, gap: true });
    const g = s.allEvents().filter((e) => e.name === "gap.found");
    expect(g).toHaveLength(1);
    expect(g[0].payload.source).toBe("gateway");
    expect(g[0].payload.reason).toContain("not reachable");
  });
});
