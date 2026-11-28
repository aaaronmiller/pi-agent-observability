// Review 6, finding 5: edges of the stream limits that single-line breaks of apps/observability/server.ts once got past the suite.
// The comment above each test says which break it kills (S6, S8, S11, S15; S13 is killed by stream-closing-frame, S7 by stream-never-read-ends).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnv, freePort, until } from "./harness";

const TOKEN = "stream-edges-token-1234567890";
const roots: string[] = [];
const procs: { kill(): void }[] = [];
afterAll(() => { for (const p of procs) p.kill(); for (const r of roots) rmSync(r, { recursive: true, force: true }); });

async function startServer(extra: Record<string, string> = {}): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "obs-edges-")); roots.push(dir);
  const port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_STREAM_HEARTBEAT_MS: "600000", ...extra });
  procs.push(Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env }));
  const base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/health`)).ok, 30000);
  return base;
}

/** A stream that reads on; `text()` is everything received so far (the chunk framing is already removed by fetch). */
async function openReading(base: string) {
  const res = await fetch(`${base}/events/stream`, { headers: { authorization: `Bearer ${TOKEN}` } });
  let text = "", done = false;
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  void (async () => { try { for (;;) { const { value, done: d } = await reader.read(); if (d) break; text += dec.decode(value, { stream: true }); } } catch { /* ended */ } done = true; })();
  return { status: res.status, text: () => text, done: () => done, stop: () => { void reader.cancel().catch(() => {}); } };
}

const EVENT = (words: string) => JSON.stringify([{ event_id: "edge-event-0001", type: "custom", session_id: "s-edge", seq: 1, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { f: words } }]);
const post = (base: string) => fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: EVENT("one two three") }).then((r) => r.body?.cancel());

/** The byte sizes of the hello frame and of the frame the server makes of EVENT, read from a stream with the default budget. */
async function measure(): Promise<{ hello: number; frame: number }> {
  const base = await startServer();
  const s = await openReading(base);
  await until(async () => s.text().includes("event: hello") && s.text().endsWith("\n\n"));
  const hello = Buffer.byteLength(s.text());
  await post(base);
  await until(async () => s.text().includes("event: event") && s.text().endsWith("\n\n"));
  const frame = Buffer.byteLength(s.text()) - hello;
  s.stop();
  return { hello, frame };
}

// kills S6: the number reader accepting 0 (x >= 0 for x > 0): a limit set to 0 means "use the default", not "no streams at all"
test("a stream limit set to 0 falls back to the default and the stream opens", async () => {
  const base = await startServer({ OBS_MAX_STREAMS_PER_TOKEN: "0", OBS_MAX_STREAMS: "0" });
  const s = await openReading(base);
  expect(s.status).toBe(200);
  s.stop();
}, 60000);

// kills S11: the budget test `windowBytes + frame > budget` turned into `>=`: a stream given exactly its whole budget is not closed
test("a stream whose budget is exactly the hello frame plus one event frame gets both and stays open", async () => {
  const { hello, frame } = await measure();
  const base = await startServer({ OBS_STREAM_QUEUE_BYTES: String(hello + frame) });
  const s = await openReading(base);
  await until(async () => s.text().includes("event: hello"));
  await post(base);
  await until(async () => s.text().includes("event: event"), 20000);
  await Bun.sleep(400);
  expect(s.text()).not.toContain("event: closed");
  expect(s.done()).toBe(false);
  s.stop();
}, 90000);

// kills S15: the skip test `frame > budget` turned into `>=`: an event frame exactly as big as the whole budget is not skipped (it is
// sent to a stream that already holds the hello frame, so the stream goes over its budget and is closed with the closing frame)
test("an event frame exactly as big as the whole budget is not replaced by the skipped notice", async () => {
  const { frame } = await measure();
  const base = await startServer({ OBS_STREAM_QUEUE_BYTES: String(frame) });
  const s = await openReading(base);
  await until(async () => s.text().includes("event: hello"));
  await post(base);
  await until(async () => s.text().includes("event: closed") || s.text().includes("event: skipped"), 20000);
  expect(s.text()).toContain("event: closed");
  expect(s.text()).not.toContain("event: skipped");
}, 90000);

// kills S8 (both closed guards removed): frames and pings that reach a stream already closed must not give its slot back early
test("a closed stream keeps its slot while more events and heartbeats reach it", async () => {
  const base = await startServer({ OBS_STREAM_QUEUE_BYTES: "65536", OBS_MAX_STREAMS_PER_TOKEN: "1", OBS_CLOSED_STREAM_IDLE_S: "20", OBS_STREAM_HEARTBEAT_MS: "100" });
  const s = await openReading(base);
  await until(async () => s.text().includes("event: hello"));
  const big = (i: number) => fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `edge-big-${i}`, type: "custom", session_id: "s-edge-big", seq: i, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { f: "ab ".repeat(10_000) } }]) }).then((r) => r.body?.cancel());
  for (let i = 1; i <= 8 && !s.text().includes("event: closed"); i++) await big(i);
  await until(async () => s.text().includes("event: closed"), 20000);
  for (let i = 20; i < 26; i++) await big(i); // more events for a stream that is closed
  await Bun.sleep(800); // and several heartbeats (every 100 ms)
  const again = await fetch(`${base}/events/stream`, { headers: { authorization: `Bearer ${TOKEN}` } });
  expect(again.status).toBe(503); // still held
  await again.body?.cancel();
}, 90000);
