// Review 4 finding 10 (follow-up 3): a stream closed for not keeping up is ended by the server on its own clock, so a client that
// reads on sees the closing frame and then the end of the response, whatever the machine's speed or the runtime's idle timer does.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { testEnv, freePort, until } from "./harness";

const TOKEN = "closed-ends-token-1234567890";
let dir: string, proc: ReturnType<typeof Bun.spawn>, port: number;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-closed-ends-"));
  port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_STREAM_QUEUE_BYTES: "65536", OBS_CLOSED_STREAM_IDLE_S: "6", OBS_STREAM_HEARTBEAT_MS: "100" });
  proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env });
  await until(async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok);
}, 30000);
afterAll(() => { proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

const words = (chars: number) => "ab ".repeat(Math.ceil(chars / 3));

test("an over-budget stream is told why and then ended by the server, for a client that reads on", async () => {
  const s = connect({ host: "127.0.0.1", port });
  s.on("error", () => {});
  let text = ""; let ended = false;
  s.on("data", (d) => { text += d.toString(); });
  s.on("close", () => { ended = true; });
  s.write(`GET /events/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`);
  await until(async () => text.startsWith("HTTP/1.1 200"));
  for (let i = 1; i <= 8; i++) { // 8 x 30 KB: more than the 64 KB budget within one window
    const r = await fetch(`http://127.0.0.1:${port}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `ce-${i}`, type: "custom", session_id: "s", seq: i, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { f: words(30_000) } }]) });
    expect(r.status).toBe(200); await r.body?.cancel();
  }
  // The client has been reading all along (the case where a later close() was never written on Bun 1.3.14): the end must come with the
  // closing frame, not after the hold time (6 s here). A timer-based end would show as more than 3 s after the frame.
  await until(async () => text.includes("event: closed"), 20000);
  const seen = Date.now();
  await until(async () => ended, 20000); // the socket itself ended by the server (not the chunk terminator, which comes with the frame, and not the client leaving)
  expect(Date.now() - seen).toBeLessThan(3000);
  s.destroy();
}, 60000);
