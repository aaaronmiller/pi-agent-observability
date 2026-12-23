// /health counted only the first store, which nothing writes any more: it said 0 events beside 47,000 stored ones (2026-12-22).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort, testEnv, until } from "./harness";

const ROOT = join(import.meta.dir, "..");
const TOKEN = "health-counts-token-1234567890";
let dir: string, base: string, proc: { kill(): void };
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-health-"));
  const env = testEnv(dir, { OBS_PORT: String(freePort()), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN });
  proc = Bun.spawn(["bun", "run", join(ROOT, "apps/observability/server.ts")], { cwd: ROOT, stdout: "ignore", stderr: "ignore", env });
  base = `http://127.0.0.1:${env.OBS_PORT}`;
  await until(async () => (await fetch(`${base}/health`)).ok);
}, 30000);
afterAll(() => { proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

test("health counts what the event store holds", async () => {
  const before = await (await fetch(`${base}/health`)).json();
  const { ObsClient } = await import("../adapters/shared/obs-client");
  const kept = { ...process.env };
  process.env.OBS_LOCAL_STATE = join(dir, "sender");
  try {
    for (const id of ["one", "two"]) {
      const c = new ObsClient({ session_id: `health-${id}`, cwd: "/w", pool: "operator", tags: [] }, base, TOKEN);
      c.emit("custom", { custom_type: "x", data: 1 });
      await c.drain(5000);
    }
  } finally { if (kept.OBS_LOCAL_STATE === undefined) delete process.env.OBS_LOCAL_STATE; else process.env.OBS_LOCAL_STATE = kept.OBS_LOCAL_STATE; }
  const after = await (await fetch(`${base}/health`)).json();
  expect(after.events_total - before.events_total).toBe(2);
  expect(after.sessions_total - before.sessions_total).toBe(2);
}, 30000);
