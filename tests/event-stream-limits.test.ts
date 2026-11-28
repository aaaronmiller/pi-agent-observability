// Finding 3: the event stream has caps (total and per credential), a bounded queue per stream that drops a slow reader
// with a clear close, streams counted by the in-flight gate, and memory released on close.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { testEnv, freePort, until } from "./harness";

const TOKEN = "stream-limits-token-1234567890";
const OTHER = "stream-limits-other-1234567890";
let dir: string, proc: ReturnType<typeof Bun.spawn>, base: string, port: number;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-streams-"));
  port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_AUTH_TOKEN_READ_ONLY: OTHER, OBS_STREAM_HEARTBEAT_MS: "400", OBS_MAX_STREAMS: "5", OBS_MAX_STREAMS_PER_TOKEN: "3", OBS_STREAM_QUEUE_BYTES: "262144", OBS_MAX_IN_FLIGHT: "8", OBS_MAX_IN_FLIGHT_PER_CLIENT: "5" });
  proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: process.env.OBS_DEBUG_STREAM === "1" ? "inherit" : "ignore", env: { ...env, ...(process.env.OBS_DEBUG_STREAM === "1" ? { OBS_DEBUG_STREAM: "1", ...(process.env.OBS_DEBUG_STREAM_END ? { OBS_DEBUG_STREAM_END: process.env.OBS_DEBUG_STREAM_END } : {}) } : {}) } });
  base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/health`)).ok);
}, 30000);
const opened: Socket[] = [];
/** Every raw stream a test opened is closed when the test ends, whether it passed or not, so a failure cannot leave a slot held for the next test. */
afterEach(() => { for (const s of opened.splice(0)) s.destroy(); });
afterAll(() => { proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

/** Opens a stream, retrying while slots of just-closed streams are on their way back. */
async function openOk(token: string) {
  let c = openStream(token);
  for (let i = 0; i < 50 && (await c.head) !== 200; i++) { c.s.destroy(); await Bun.sleep(100); c = openStream(token); }
  expect(await c.head).toBe(200);
  return c;
}

/** A raw stream client that reads only when told to. */
function openStream(token: string): { s: Socket; head: Promise<number>; received: () => number; ended: Promise<boolean>; text: () => string; resume: () => void } {
  const s = connect({ host: "127.0.0.1", port });
  opened.push(s);
  let bytes = 0, got = "", all = "";
  let resolveHead: (n: number) => void; const head = new Promise<number>((r) => { resolveHead = r; });
  const ended = new Promise<boolean>((r) => { s.on("end", () => r(true)); s.on("close", () => r(true)); s.on("error", () => r(true)); });
  s.pause();
  const dbg = (m: string) => { if (process.env.OBS_DEBUG_STREAM === "1") console.error(`[stream-debug ${new Date().toISOString()}] client: ${m}`); };
  s.on("end", () => dbg(`socket end; received=${bytes}`)); s.on("close", () => dbg(`socket close; received=${bytes}`)); s.on("error", (e) => dbg(`socket error ${e}; received=${bytes}`));
  let sawClosed = false;
  s.on("data", (d) => { bytes += d.length; all += d.toString(); if (!sawClosed && all.includes("event: closed")) { sawClosed = true; dbg(`closing frame arrived; received=${bytes}`); } if (!got) { got = d.toString(); resolveHead(Number(/^HTTP\/1\.1 (\d+)/.exec(got)?.[1] ?? 0)); } });
  s.write(`GET /events/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
  s.resume(); // read the first answer, then stop reading
  setTimeout(() => s.pause(), 300);
  return { s, head, received: () => bytes, ended, text: () => all, resume: () => s.resume() };
}
/** Text of about this many characters that redaction keeps (spaces break it into short words; a long unbroken run is replaced by a few characters). */
const words = (chars: number) => "ab ".repeat(Math.ceil(chars / 3));
const post = (n: number) => fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `ev-${n}-${Math.random()}`, type: "custom", session_id: "s-stream", seq: n, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { filler: words(30_000) } }]) });

/** Memory and slots are released on close: the credential's whole allowance can be taken again. */
async function allSlotsFree() {
  await until(async () => {
    const cs = [1, 2, 3].map(() => openStream(TOKEN));
    const codes = await Promise.all(cs.map((c) => c.head));
    for (const c of cs) c.s.destroy();
    return codes.every((n) => n === 200);
  }, 30000);
}

test("streams are capped per credential and in total, with a clear refusal", async () => {
  const mine = [openStream(TOKEN), openStream(TOKEN), openStream(TOKEN)];
  for (const c of mine) expect(await c.head).toBe(200);
  const fourth = await fetch(`${base}/events/stream`, { headers: { authorization: `Bearer ${TOKEN}` } });
  expect(fourth.status).toBe(503);
  expect((await fourth.json()).error).toBe("server busy");
  const theirs = [openStream(OTHER), openStream(OTHER)];
  for (const c of theirs) expect(await c.head).toBe(200);
  const sixth = await fetch(`${base}/events/stream`, { headers: { authorization: `Bearer ${OTHER}` } });
  expect(sixth.status).toBe(503); // five in total
  for (const c of [...mine, ...theirs]) c.s.destroy();
  // memory and slots are released on close: a new stream is accepted again
  await allSlotsFree();
}, 60000);

test("with every stream slot taken, an emit and an ordinary read still succeed promptly (streams have their own budget)", async () => {
  await allSlotsFree();
  const held = [];
  for (const tok of [TOKEN, TOKEN, TOKEN, OTHER, OTHER]) held.push(await openOk(tok));
  const w = await post(900001);
  expect(w.status).toBe(200); await w.body?.cancel();
  const r = await fetch(`${base}/sessions`, { headers: { authorization: `Bearer ${TOKEN}` } });
  expect(r.status).toBe(200); await r.body?.cancel();
  const h = await fetch(`${base}/read/health`, { headers: { authorization: `Bearer ${OTHER}`, host: `127.0.0.1:${port}` } });
  expect(h.status).toBeLessThan(500); await h.body?.cancel();
  for (const c of held) c.s.destroy();
  await allSlotsFree();
}, 60000);

test("non-reading streams and large events keep server memory under a stated bound, and a single oversized event neither exceeds the budget nor ends a stream", async () => {
  await allSlotsFree();
  const rss = () => Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${proc.pid}/status`, "utf8"))?.[1] ?? 0) / 1024;
  const streams: ReturnType<typeof openStream>[] = [];
  for (const tok of [TOKEN, TOKEN, TOKEN, OTHER, OTHER]) streams.push(await openOk(tok));
  const before = rss();
  const big = (n: number, size: number) => fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `big-${n}-${Math.random()}`, type: "custom", session_id: "s-big", seq: n, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { filler: words(size) } }]) });
  for (let i = 1; i <= 300; i++) { const r = await big(i, 90_000); await r.body?.cancel(); } // 27 MB to each of five streams: 135 MB if buffered
  const growth = rss() - before;
  expect(growth).toBeLessThan(60); // MB; the budget is 0.25 MB a stream
  // one event larger than the whole budget: skipped for streams, which stay open
  for (const c of streams) c.s.destroy();
  await allSlotsFree();
  const one = await openOk(TOKEN);
  one.resume();
  const huge = await fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `huge-${Math.random()}`, type: "custom", session_id: "s-huge", seq: 1, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`k${i}`, words(1000)])) }]) });
  expect(huge.status).toBe(200); // not refused: the event is stored and only its frame is skipped for streams (600 short fields: redaction cuts one long string and joins few, so many short ones stay large)
  await huge.body?.cancel();
  await until(async () => { one.resume(); return one.text().includes("event: skipped"); }, 30000); // polled: a loaded machine delivers late
  expect(one.received()).toBeLessThan(10_000);
  expect(one.text()).toContain("event: skipped");
  expect(one.s.destroyed).toBe(false);
  one.s.destroy();
}, 120000);

test("a stream given more than its budget is closed with a clear frame and nothing more is buffered for it; a fresh stream still works", async () => {
  await allSlotsFree();
  const slow = await openOk(TOKEN); // never reads after its first answer
  const N = 300; // about 9 MB broadcast: far more than the stream's budget
  for (let i = 1; i <= N; i++) { const r = await post(i); await r.body?.cancel(); }
  const t0 = Date.now(); const probe = process.env.OBS_DEBUG_STREAM === "1" ? setInterval(() => console.error(`[stream-debug ${new Date().toISOString()}] client: +${Date.now() - t0}ms received=${slow.received()} destroyed=${slow.s.destroyed} readable=${slow.s.readable} paused=${slow.s.isPaused()} flowing=${String(slow.s.readableFlowing)} readableLength=${slow.s.readableLength} bufferSize=${slow.s.bufferSize}`), 500) : null;
  if (process.env.OBS_DEBUG_STREAM === "1") console.error(`[stream-debug ${new Date().toISOString()}] client: resume (received=${slow.received()})`);
  if (process.env.OBS_DEBUG_STREAM === "1") setTimeout(() => { try { const r = Bun.spawnSync(["ss", "-tnoi", "( sport = :" + port + " or dport = :" + port + " )"]); console.error(`[stream-debug ${new Date().toISOString()}] sockets at +6 s:\n` + r.stdout.toString()); } catch (e) { console.error("ss unavailable", String(e)); } }, 6000);
  slow.resume();
  const endedFirst = await Promise.race([slow.ended, Bun.sleep(30_000).then(() => false)]);
  if (probe) clearInterval(probe);
  expect(endedFirst).toBe(true); // closed by the server (after its 3 s idle limit)
  expect(slow.received()).toBeLessThan(600_000);        // got the budget, not the 9 MB
  expect(slow.text()).toContain("event: closed");        // and was told why
  await allSlotsFree();
  let fresh = await fetch(`${base}/events/stream`, { headers: { authorization: `Bearer ${TOKEN}` } });
  for (let i = 0; i < 40 && fresh.status !== 200; i++) { await Bun.sleep(100); fresh = await fetch(`${base}/events/stream`, { headers: { authorization: `Bearer ${TOKEN}` } }); }
  expect(fresh.status).toBe(200);
  const reader = fresh.body!.getReader();
  await reader.read(); // hello
  const small = await fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: "ev-small", type: "custom", session_id: "s-small", seq: 1, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { a: 1 } }]) });
  await small.body?.cancel();
  // heartbeats (a ": ping" frame every 0.4 s here) may come before the event: read until the event shows, within a generous bound
  let seen = "";
  const dec = new TextDecoder();
  const deadline = Date.now() + 30_000;
  while (!seen.includes("ev-small") && Date.now() < deadline) {
    const got = await Promise.race([reader.read(), Bun.sleep(5000).then(() => null)]);
    if (!got || (got as any).done) break;
    seen += dec.decode((got as any).value);
  }
  expect(seen).toContain("ev-small");
  await reader.cancel();
}, 120000);
