// Review 4 finding 10 (security follow-up): the hold time of a closed stream is bounded. A huge OBS_CLOSED_STREAM_IDLE_S used to overflow
// the timer, which then fired at once and gave the slot back while the client's socket was still open.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { testEnv, freePort, until } from "./harness";

const TOKEN = "hold-bound-token-1234567890";
let dir: string, proc: ReturnType<typeof Bun.spawn>, port: number;
const sockets: Socket[] = [];
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-hold-bound-"));
  port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_MAX_STREAMS_PER_TOKEN: "1", OBS_STREAM_QUEUE_BYTES: "65536", OBS_CLOSED_STREAM_IDLE_S: "99999999999" });
  proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env });
  await until(async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok);
}, 30000);
afterEach(() => { for (const s of sockets.splice(0)) s.destroy(); });
afterAll(() => { proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

test("a closed stream keeps its slot for a bounded, non-zero time even when the configured hold is absurdly large", async () => {
  const s = connect({ host: "127.0.0.1", port }); sockets.push(s); s.on("error", () => {});
  let text = ""; s.on("data", (d) => { text += d.toString(); }); s.pause();
  s.write(`GET /events/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`);
  s.resume(); setTimeout(() => s.pause(), 200);
  await until(async () => text.startsWith("HTTP/1.1 200"));
  for (let i = 1; i <= 6; i++) {
    const r = await fetch(`http://127.0.0.1:${port}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `hb-${i}`, type: "custom", session_id: "s", seq: i, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { f: "ab ".repeat(15_000) } }]) });
    expect(r.status).toBe(200); await r.body?.cancel();
  }
  await Bun.sleep(1500);
  const r = await fetch(`http://127.0.0.1:${port}/events/stream`, { headers: { authorization: `Bearer ${TOKEN}` } });
  expect(r.status).toBe(503); // still held a second and a half on
  await r.body?.cancel();
}, 60000);
