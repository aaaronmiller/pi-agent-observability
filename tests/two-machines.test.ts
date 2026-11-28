import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { ENVELOPE_VERSION } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const script = join(import.meta.dir, "../deploy/link-remote-obs.sh");

describe("two machines", () => {
  test("events from machine-a and machine-b are both present and every one names its machine", () => {
    const d = mkdtempSync(join(tmpdir(), "obs-2m-")); roots.push(d);
    const s = openEventStore(join(d, "state", "events.sqlite"));
    const mk = (m: string, seq: number) => ({ envelope_version: ENVELOPE_VERSION, producer_id: `producer-${m}`, producer_epoch: 1, seq, source: "harness-a", machine_id: m, occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: {} });
    ingestBatch(s, [mk("machine-a", 1), mk("machine-b", 1), mk("machine-a", 2), mk("machine-b", 2)]);
    const evs = s.allEvents();
    expect(new Set(evs.map((e) => e.machine_id))).toEqual(new Set(["machine-a", "machine-b"]));
    expect(evs.every((e) => e.machine_id.length > 0)).toBe(true);
  });

  test("the link script holds no network address as a default", () => {
    const text = readFileSync(script, "utf8");
    // the loopback address is the tunnel's own end, not a default for another machine
    const addresses = (text.match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g) ?? []).filter((a) => a !== "127.0.0.1");
    expect(addresses).toEqual([]);
  });

  test("the link script refuses to start with no server host setting, naming the setting", () => {
    const r = Bun.spawnSync(["bash", script], { env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent-home" }, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.toString() + r.stdout.toString()).toContain("OBS_SERVER_HOST");
  }, 60_000);
});
