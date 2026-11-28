// Review 4 finding 10: the slot of a stream closed for not keeping up is held while its client's socket stays open, and is
// given back when the hold time (10 s here) has passed. A stream that was closed is ended by the server, so the client's going is no longer seen.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { testEnv, freePort, until } from "./harness";

const TOKEN = "slot-release-token-1234567890";
let dir: string, proc: ReturnType<typeof Bun.spawn>, port: number;
const sockets: Socket[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-slot-release-"));
  port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_STREAM_HEARTBEAT_MS: "200", OBS_MAX_STREAMS_PER_TOKEN: "3", OBS_STREAM_QUEUE_BYTES: "262144", OBS_CLOSED_STREAM_IDLE_S: "10" });
  proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env });
  await until(async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok);
}, 30000);
afterEach(() => { for (const s of sockets.splice(0)) s.destroy(); });
afterAll(() => { proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

const words = (chars: number) => "ab ".repeat(Math.ceil(chars / 3));
const statusOfNewStream = async () => { const r = await fetch(`http://127.0.0.1:${port}/events/stream`, { headers: { authorization: `Bearer ${TOKEN}` } }); const n = r.status; await r.body?.cancel(); return n; };

test("a stream closed for not keeping up keeps its slot for the hold time while its socket is open, and gives it back after", async () => {
  const heads: Promise<string>[] = [];
  for (let i = 0; i < 3; i++) {
    const s = connect({ host: "127.0.0.1", port });
    sockets.push(s);
    s.on("error", () => {});
    heads.push(new Promise((r) => s.once("data", (d) => { s.pause(); r(d.toString()); })));
    s.write(`GET /events/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`);
  }
  for (const h of await Promise.all(heads)) expect(h.startsWith("HTTP/1.1 200")).toBe(true);
  expect(await statusOfNewStream()).toBe(503); // three of three taken
  for (let i = 1; i <= 12; i++) { // 1 MB: far over each stream's 0.25 MB budget, so every stream is closed with a closing frame
    const r = await fetch(`http://127.0.0.1:${port}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `rel-${i}`, type: "custom", session_id: "s", seq: i, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { f: words(90_000) } }]) });
    expect(r.status).toBe(200); await r.body?.cancel();
  }
  expect(await statusOfNewStream()).toBe(503); // closed a moment ago, sockets still open and unread: the slots are still held
  await until(async () => (await statusOfNewStream()) === 200, 30000); // given back after the hold time, with the sockets still open
}, 90000);
