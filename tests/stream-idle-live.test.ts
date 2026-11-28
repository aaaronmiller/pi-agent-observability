// Review 4 finding 10 (follow-up): the stream idle close, tested against a live server on a random loopback port and not only the tracker.
//
// KNOWN DEFECT, held as H-51: this requirement is not met on Bun 1.3.14, so the test is declared with test.failing (it passes while the
// server does not close a stalled reader, and fails the day it does, which is the cue to turn it into a plain test). Measured: Bun drains
// a stream's controller queue into its own unbounded send buffer whatever the client reads (a paused client received 50 bytes while 27 MB
// was enqueued and desiredSize stayed full), and its idle timeout does not drop a client that stops reading while small heartbeats still go
// out. The tracker only sees desiredSize, so it never fires; the stalled stream keeps its slot for as long as the socket is open.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnv, freePort, until } from "./harness";

const TOKEN = "stream-idle-live-token-1234567890";
let dir: string, proc: ReturnType<typeof Bun.spawn>, port: number;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-idle-live-"));
  port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_STREAM_HEARTBEAT_MS: "100", OBS_STREAM_IDLE_MS: "500", OBS_MAX_STREAMS_PER_TOKEN: "1" });
  proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env });
  await until(async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok);
}, 30000);
afterAll(() => { proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

test.failing("a reader that stops reading is dropped by the idle rule and its slot comes back while its socket is still open", async () => {
  let text = "";
  const stalled = await Bun.connect({ hostname: "127.0.0.1", port, socket: {
    open(s) { s.write(`GET /events/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`); },
    data(s, d) { text += d.toString(); s.pause(); }, // takes the first answer, then stops reading for good
  } });
  try {
    await until(async () => text.includes("200"), 10000);
    const status = async () => { const r = await fetch(`http://127.0.0.1:${port}/events/stream`, { headers: { authorization: `Bearer ${TOKEN}` } }); const n = r.status; await r.body?.cancel(); return n; };
    expect(await status()).toBe(503); // the one slot is taken
    await until(async () => (await status()) === 200, 10000); // idle limit 0.5 s: the slot must come back without the client closing
  } finally { stalled.terminate(); }
}, 60000);
