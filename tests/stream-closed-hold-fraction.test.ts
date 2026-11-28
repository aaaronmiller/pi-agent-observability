// Review 6, finding 2. A hold time below 1 second (0.5, 0.999, 1e-9) used to floor to 0: the slot of a closed stream was given back at
// once and the runtime's idle timer was turned off, so a paused socket kept its queued bytes. The hold is now at least 1 second: right
// after the closing frame, the credential's only slot is still taken.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { testEnv, freePort, until } from "./harness";

const TOKEN = "hold-fraction-token-1234567890";
const roots: string[] = [];
const procs: { kill(): void }[] = [];
const sockets: Socket[] = [];
afterAll(() => { for (const s of sockets) s.destroy(); for (const p of procs) p.kill(); for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const words = (chars: number) => "ab ".repeat(Math.ceil(chars / 3));

for (const hold of ["0.5", "0.999", "1e-9"]) {
  test(`OBS_CLOSED_STREAM_IDLE_S=${hold}: the slot of a stream just closed is still held`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "obs-hold-fraction-")); roots.push(dir);
    const port = freePort();
    const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_STREAM_QUEUE_BYTES: "65536", OBS_MAX_STREAMS_PER_TOKEN: "1", OBS_CLOSED_STREAM_IDLE_S: hold, OBS_STREAM_HEARTBEAT_MS: "100" });
    procs.push(Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env }));
    const base = `http://127.0.0.1:${port}`;
    await until(async () => (await fetch(`${base}/health`)).ok, 30000);
    const s = connect({ host: "127.0.0.1", port });
    sockets.push(s);
    s.on("error", () => {});
    let text = "";
    s.on("data", (d) => { text += d.toString(); }); // a client that reads on
    s.write(`GET /events/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`);
    await until(async () => text.startsWith("HTTP/1.1 200"));
    for (let i = 1; i <= 8 && !text.includes("event: closed"); i++) { // 8 x 30 KB: more than the 64 KB budget
      const r = await fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `hf-${hold}-${i}`, type: "custom", session_id: "s", seq: i, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { f: words(30_000) } }]) });
      await r.body?.cancel();
    }
    await until(async () => text.includes("event: closed"), 20000);
    const again = await fetch(`${base}/events/stream`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(again.status).toBe(503); // the slot is still held (a hold of 0 would have given it back already: 200)
    await again.body?.cancel();
  }, 60000);
}
