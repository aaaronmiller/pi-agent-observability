// Review 7, finding 1 (held row H-51, option b). A client that has stopped reading and is fed BELOW the window budget was never closed:
// the runtime buffers whatever it is given without limit (RSS 62 to 210 MB in 25 s). The stream now has a cap on the bytes it has been
// given that its reader has not taken (OBS_STREAM_UNREAD_BYTES, default 8 MB), read from the kernel's send queue for the connection
// (see apps/observability/stream-unread.ts for why nothing the runtime reports can be used). Past the cap the stream is closed with the
// closing frame, as for the budget.
// The paused client is a separate process (bash with /dev/tcp that never reads): a paused socket inside the test process keeps reading
// for itself and would hide the effect.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnv, freePort, until, collectStderr } from "./harness";
import { sendQueues, UnreadTracker } from "../apps/observability/stream-unread";

const TOKEN = "unread-cap-token-1234567890";
let dir: string, proc: ReturnType<typeof Bun.spawn>, port: number, base: string, serverLog: () => string;
const children: ReturnType<typeof Bun.spawn>[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-unread-"));
  port = freePort();
  // The window is 1 s so the budget (4 MB) allows 4 MB/s: the feed below, 2 MB/s, is well under it. The cap is the default (8 MB).
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_STREAM_WINDOW_MS: "1000", OBS_CLOSED_STREAM_IDLE_S: "3", OBS_DEBUG_STREAM: "1" });
  proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "pipe", env });
  serverLog = collectStderr(proc);
  base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/health`)).ok);
}, 30000);
afterAll(() => { for (const c of children) c.kill(); proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

const rssMb = (pid: number) => { const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8")); return m ? Number(m[1]) / 1024 : 0; };

test("unit: the tracker counts bytes given since the send queue was last seen empty, and says nothing before it has seen the kernel", () => {
  const t = new UnreadTracker();
  t.give(1000);
  expect(t.unread(), "no kernel reading yet: no figure").toBe(0);
  t.observe(null);
  expect(t.unread(), "an unreadable table is no reading").toBe(0);
  t.observe(500);
  expect(t.unread()).toBe(1000);
  t.give(2000);
  t.observe(700);
  expect(t.unread(), "a non-empty queue does not move the mark").toBe(3000);
  expect(t.wouldBe(100)).toBe(3100);
  t.observe(0);
  expect(t.unread(), "an empty queue: everything given so far was taken").toBe(0);
  t.give(40);
  expect(t.unread()).toBe(40);
});

test("unit: the kernel table is read for one local port only, as client port -> send queue bytes", () => {
  const text = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:A8F0 0100007F:D431 01 00280000:00000000 00:00000000 00000000  1000        0 1 1 1",
    "   1: 0100007F:A8F0 0100007F:D432 01 00000000:00000000 00:00000000 00000000  1000        0 2 1 1",
    "   2: 0100007F:1F90 0100007F:D433 01 00000FFF:00000000 00:00000000 00000000  1000        0 3 1 1",
  ].join("\n");
  const m = sendQueues(text, 0xA8F0);
  expect([...m.entries()]).toEqual([[0xD431, 0x280000], [0xD432, 0]]);
});

test("a client that stopped reading, fed at 2 MB/s (half the budget), is closed at the cap with the server's memory bounded; a client that reads is not touched", async () => {
  // a reader in this process: counts every event it is sent and notes a closing frame
  let readEvents = 0, readerClosed = false, readerEnded = false;
  const ctl = new AbortController();
  const res = await fetch(`${base}/events/stream`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: ctl.signal });
  (async () => {
    const dec = new TextDecoder(); let buf = "";
    try { for await (const c of res.body as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const fr = buf.slice(0, i); buf = buf.slice(i + 2); if (/^event: event$/m.test(fr)) readEvents++; if (/^event: closed$/m.test(fr)) readerClosed = true; } } } catch { /* aborted */ }
    readerEnded = true;
  })();
  // the paused client: connects, asks for the stream, and then never reads
  const paused = Bun.spawn(["bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${port}; printf 'GET /events/stream HTTP/1.1\\r\\nHost: 127.0.0.1:${port}\\r\\nAuthorization: Bearer ${TOKEN}\\r\\nConnection: close\\r\\n\\r\\n' >&3; sleep 120`], { stdout: "ignore", stderr: "ignore" });
  children.push(paused);
  await Bun.sleep(500);

  const rss0 = rssMb(proc.pid);
  let rssPeak = rss0, posted = 0, bytesPosted = 0, closedAt = -1;
  const t0 = Date.now();
  const filler = "ab ".repeat(10_000); // 30 KB of words (a long run of one character would be scrubbed as a blob)
  for (let i = 1; Date.now() - t0 < 25_000; i++) {
    const body = JSON.stringify([{ event_id: `uc-${i}`, type: "custom", session_id: "s-uc", seq: i, ts: "2026-11-28T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { f: filler } }]);
    const r = await fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body });
    await r.body?.cancel();
    posted++; bytesPosted += 30_100;
    rssPeak = Math.max(rssPeak, rssMb(proc.pid));
    if (closedAt < 0 && /close decided: [^\n]*unread/.test(serverLog())) { closedAt = posted; break; }
    // pace: 2 MB/s is about 66 events a second; fetch itself takes a few ms, so sleep the rest of each 15 ms slot
    await Bun.sleep(Math.max(0, i * 15 - (Date.now() - t0)));
  }
  console.log(`unread-cap: closed after ${posted} events (${(bytesPosted / 1048576).toFixed(1)} MB) in ${Date.now() - t0} ms; server RSS ${rss0.toFixed(0)} to peak ${rssPeak.toFixed(0)} MB`);
  expect(closedAt, `the stream was closed for unread bytes (log: ${serverLog().split("\n").filter((l) => l.includes("close decided")).join(" | ")})`).toBeGreaterThan(0);
  // closed after about 8 MB were given since the queue was last empty; the kernel takes the first few MB, so this is a bound, not a count
  expect(bytesPosted, "bytes given before the close").toBeLessThan(8 * 1024 * 1024 + 3 * 1024 * 1024);
  expect(rssPeak - rss0, `server memory growth (MB) while the paused client was fed: ${rss0.toFixed(0)} to ${rssPeak.toFixed(0)}`).toBeLessThan(40);
  // the reader was never cut off and got every event
  expect(readerClosed, "the reading client got no closing frame").toBe(false);
  await until(async () => readEvents >= posted, 5000).catch(() => {});
  expect(readEvents, "the reading client got every event").toBe(posted);
  expect(readerEnded).toBe(false);
  ctl.abort();
}, 90000);
