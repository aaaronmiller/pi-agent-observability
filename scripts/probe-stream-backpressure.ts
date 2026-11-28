// Probe 4: the failing test's key condition. A client reads the first answer, then stops reading while a large broadcast
// goes past the stream's budget; the server closes the stream; the client then resumes. Says whether its socket ends.
// Run: bun scripts/probe-stream-backpressure.ts   (about 2 minutes; one line per case)
// Cases: a minimal Bun server and the real apps/observability/server.ts, each with a paused client and with a client that keeps reading.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, release as osRelease } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { testEnv, freePort, until } from "../tests/harness";

const enc = new TextEncoder();
const words = (n: number) => "ab ".repeat(Math.ceil(n / 3));
const BUDGET = 262144;
const t = () => new Date().toISOString().slice(14, 23);

/** The client: reads the first answer, then pauses while `pause` is true; resume() when told. Resolves with what happened. */
function client(port: number, token: string | null, pause: boolean) {
  const s = connect({ host: "127.0.0.1", port });
  let bytes = 0, text = "", ended = false, how = "";
  s.on("error", (e) => { ended = true; how += ` error:${(e as any).code}`; });
  s.on("end", () => { ended = true; how += " end"; });
  s.on("close", () => { ended = true; how += " close"; });
  s.on("data", (d) => { bytes += d.length; text += d.toString(); });
  s.write(`GET /events/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${token ? `Authorization: Bearer ${token}\r\n` : ""}Connection: close\r\n\r\n`);
  if (pause) setTimeout(() => s.pause(), 300);
  return { s, bytes: () => bytes, text: () => text, ended: () => ended, how: () => how.trim(), resume: () => s.resume() };
}

async function waitEnd(c: ReturnType<typeof client>, ms: number): Promise<string> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (c.ended()) return `ENDED after ${Date.now() - t0} ms (${c.how()}), received=${c.bytes()}, closing frame ${c.text().includes("event: closed") ? "seen" : "NOT seen"}`; await Bun.sleep(50); }
  return `NOT ENDED within ${ms / 1000} s, received=${c.bytes()}, closing frame ${c.text().includes("event: closed") ? "seen" : "NOT seen"}`;
}

/** A minimal server: one stream, a per-stream byte window like the real one, a closing frame, then close() after 3 s. */
async function minimal(pause: boolean): Promise<string> {
  let ctl!: ReadableStreamDefaultController<Uint8Array>; let windowBytes = 0, closedAt = 0, closed = false;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: 30,
    async fetch(req, srv) {
      if (new URL(req.url).pathname === "/post") {
        const frame = enc.encode(`data: ${words(30_000)}\n\n`);
        if (!closed) {
          if (windowBytes + frame.byteLength > BUDGET) {
            closed = true; closedAt = Date.now();
            ctl.enqueue(enc.encode('event: closed\ndata: {"reason":"probe"}\n\n'));
            srv.timeout(req, 3); // as the real server does (a different request, so no effect; kept for the same call shape)
            setTimeout(() => { try { ctl.close(); console.error(`${t()} minimal: controller.close() ran`); } catch (e) { console.error(`${t()} minimal: close threw ${e}`); } }, 3000);
          } else { ctl.enqueue(frame); windowBytes += frame.byteLength; }
        }
        return new Response("ok");
      }
      return new Response(new ReadableStream<Uint8Array>({ start(c) { ctl = c; c.enqueue(enc.encode("event: hello\n\n")); } }, { highWaterMark: BUDGET, size: (x) => x?.byteLength ?? 1 }),
        { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
    },
  });
  const c = client(server.port as number, null, pause);
  await until(async () => c.bytes() > 0);
  for (let i = 0; i < 300; i++) { const r = await fetch(`http://127.0.0.1:${server.port}/post`); await r.body?.cancel(); } // about 9 MB offered
  await Bun.sleep(3500); // the server has closed it by now
  if (pause) c.resume();
  const out = await waitEnd(c, 15_000);
  c.s.destroy(); server.stop(true);
  return out;
}

/** The real server, as the failing test starts it. */
async function real(pause: boolean): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "obs-probe-"));
  const token = "probe-token-1234567890-abcdef";
  const port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: token, OBS_STREAM_HEARTBEAT_MS: "400", OBS_MAX_STREAMS: "5", OBS_MAX_STREAMS_PER_TOKEN: "3", OBS_STREAM_QUEUE_BYTES: String(BUDGET), OBS_DEBUG_STREAM: "1" });
  const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "inherit", env });
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok);
    const c = client(port, token, pause);
    await until(async () => c.text().startsWith("HTTP/1.1 200"));
    for (let i = 1; i <= 300; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/events`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `p-${i}-${Math.random()}`, type: "custom", session_id: "s", seq: i, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { filler: words(30_000) } }]) });
      await r.body?.cancel();
    }
    await Bun.sleep(3500);
    console.error(`${t()} client: resuming (paused=${pause}), received=${c.bytes()}`);
    if (pause) c.resume();
    const out = await waitEnd(c, 15_000);
    c.s.destroy();
    return out;
  } finally { proc.kill(); rmSync(dir, { recursive: true, force: true }); }
}

console.log(`bun ${Bun.version} ${process.platform} ${osRelease()}`);
for (const [name, f] of [["minimal server, client paused then resumed", () => minimal(true)], ["minimal server, client keeps reading", () => minimal(false)], ["real server.ts, client paused then resumed", () => real(true)], ["real server.ts, client keeps reading", () => real(false)]] as const) {
  console.log(name.padEnd(46), await f());
}
