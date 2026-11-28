// Review 3, finding 4: a stream closed for not keeping up must not give its slot back while its socket stays open, or memory
// climbs each round as a client that never reads keeps opening new streams. The client is a small Python program (a socket with a
// tiny receive buffer that is never read; Bun's own sockets read ahead and hide the fault).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnv, freePort, until } from "./harness";

const TOKEN = "slot-held-token-1234567890";
let dir: string, proc: ReturnType<typeof Bun.spawn>, port: number;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-slot-"));
  port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_STREAM_HEARTBEAT_MS: "400" });
  proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env });
  await until(async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok);
}, 30000);
afterAll(() => { proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

test("ten rounds of streams that are never read, with every old socket kept open, do not make server memory climb", async () => {
  expect(Bun.which("python3")).not.toBeNull(); // the client below needs it; a missing one is a failure, not a pass
  const py = Bun.spawn(["python3", "-I", join(import.meta.dir, "fixtures", "slow-streams.py"), String(port), String(proc.pid), TOKEN, "10"], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(py.stdout).text();
  expect(await py.exited).toBe(0);
  const mb = out.trim().split("\n").map(Number);
  expect(mb.length).toBe(10);
  // measured before the fix: 115 MB after round 0 and 228 MB after round 9, rising each round; after it the figure moves about +-30 MB around 100
  expect(Math.min(...mb.slice(6)) - mb[1]).toBeLessThan(50);
}, 150000);
