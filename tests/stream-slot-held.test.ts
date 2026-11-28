// Review 3, finding 4: a stream closed for not keeping up must not give its slot back while its socket stays open, or memory
// climbs each round as a client that never reads keeps opening new streams. The client is TypeScript (node:net sockets that are paused
// and never read, every one kept open); it replaced a Python program, so the test needs nothing but bun.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { readFileSync } from "node:fs";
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

const rssMb = (pid: number) => Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) / 1024;
/** Text that redaction keeps (spaces break it into short words); a long unbroken run would be replaced by a few characters. */
const words = (chars: number) => "ab ".repeat(Math.ceil(chars / 3));
const held: Socket[] = [];
afterEach(() => { for (const s of held.splice(0)) s.destroy(); });

function openStream(): Socket {
  const s = connect({ host: "127.0.0.1", port });
  held.push(s);
  s.on("error", () => {});
  s.pause(); // never read: the answer and every frame stay on the wire
  s.write(`GET /events/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`);
  return s;
}

test("ten rounds of streams that are never read, with every old socket kept open, do not make server memory climb", async () => {
  const mb: number[] = [];
  let seq = 0;
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 5; i++) openStream();
    await Bun.sleep(300);
    for (let i = 0; i < 60; i++) { // 5.4 MB: over each stream's 4 MB default budget
      seq++;
      const r = await fetch(`http://127.0.0.1:${port}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `slow-${seq}`, type: "custom", session_id: "s", seq, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { f: words(90_000) } }]) });
      await r.body?.cancel();
    }
    await Bun.sleep(300);
    mb.push(Math.round(rssMb(proc.pid)));
  }
  expect(mb.length).toBe(10);
  // measured before the fix: 115 MB after round 0 and 228 MB after round 9, rising each round; after it the figure moves about +-30 MB around 100
  expect(Math.min(...mb.slice(6)) - mb[1]).toBeLessThan(50);
}, 150000);
