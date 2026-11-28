// Review 6, findings 1 and 3. A stream closed for not keeping up, under the DEFAULT 4 MB budget (more than the kernel socket buffer
// holds, so bytes and the closing frame wait inside the server), must still deliver the closing frame to a client that was paused at the
// close and resumes within the hold time (default 10 s); and a client that never reads again must have its socket ended by the server
// within that hold time plus a small margin, well before the runtime's own 30 s idle limit.
// State and port are private to this file; the server runs with the default budget and the default hold (OBS_CLOSED_STREAM_IDLE_S unset).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { testEnv, freePort, until, collectStderr, closeTimes, idleTimesSet } from "./harness";

const TOKEN = "closing-frame-token-1234567890";
let dir: string, proc: ReturnType<typeof Bun.spawn>, port: number, base: string, serverLog: () => string;
const opened: Socket[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-closing-frame-"));
  port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_STREAM_HEARTBEAT_MS: "400", OBS_DEBUG_STREAM: "1" });
  proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "pipe", env });
  serverLog = collectStderr(proc);
  base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/health`)).ok);
}, 30000);
afterAll(() => { for (const s of opened) s.destroy(); proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

const words = (chars: number) => "ab ".repeat(Math.ceil(chars / 3));

/** A raw stream client: reads the first answer, then stops reading until resume() is called. */
function pausedClient() {
  const s = connect({ host: "127.0.0.1", port });
  opened.push(s);
  let bytes = 0, text = "", ended = false;
  s.on("error", () => { ended = true; });
  s.on("end", () => { ended = true; });
  s.on("close", () => { ended = true; });
  s.on("data", (d) => { bytes += d.length; text += d.toString("latin1"); });
  s.pause();
  s.write(`GET /events/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`);
  s.resume();
  setTimeout(() => s.pause(), 300);
  return { s, bytes: () => bytes, text: () => text, ended: () => ended, resume: () => s.resume() };
}

/** More than the default 4 MB budget, broadcast to every open stream. */
async function flood(session: string, count = 170) {
  for (let i = 1; i <= count; i++) {
    const r = await fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `cf-${Math.random()}`, type: "custom", session_id: session, seq: i, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { filler: words(30_000) } }]) });
    await r.body?.cancel();
  }
}

/** State of the server's end of a connection, read from the kernel table of this machine: "01" is ESTABLISHED. */
function serverSideState(clientPort: number): string | null {
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, "0");
  for (const line of readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length > 3 && f[1].endsWith(":" + hex(port)) && f[2].endsWith(":" + hex(clientPort))) return f[3];
  }
  return null;
}

/** Every row of the kernel tables that belongs to this connection, raw, for a failure message. */
function rawRows(clientPort: number): string {
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, "0");
  const out: string[] = [];
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try { for (const line of readFileSync(f, "utf8").split("\n").slice(1)) { const x = line.trim().split(/\s+/); if (x.length > 3 && (x[1].endsWith(":" + hex(clientPort)) || x[2].endsWith(":" + hex(clientPort)))) out.push(`${f.slice(-4)} ${x[1]}>${x[2]} st=${x[3]} q=${x[4]}`); } } catch { /* table missing */ }
  }
  return out.join(" ; ") || "no rows";
}

test("under the default budget, a client paused at the close and resumed 0.5, 2 and 5 s later gets the closing frame and the end", async () => {
  const delays = [500, 2000, 5000];
  const clients = delays.map(() => pausedClient());
  await until(async () => clients.every((c) => c.text().startsWith("HTTP/1.1 200")));
  await flood("s-cf-resume");
  const t0 = Date.now();
  await Promise.all(clients.map(async (c, i) => {
    await Bun.sleep(Math.max(0, delays[i] - (Date.now() - t0)));
    c.resume();
  }));
  await until(async () => clients.every((c) => c.ended()), 30000);
  clients.forEach((c, i) => {
    expect(c.bytes(), `client resumed after ${delays[i]} ms received a whole budget`).toBeGreaterThan(3_500_000);
    expect(c.text().endsWith("event: closed\ndata: {\"reason\":\"reader is not keeping up with the events sent\"}\n\n0\r\n\r\n") || c.text().includes("event: closed"), `closing frame, client resumed after ${delays[i]} ms`).toBe(true);
  });
}, 90000);

test("a client that never reads again has its socket ended by the server within 13 s of the server's own close decision (hold 10 s plus 3 s; the idle time set is 10), not at the runtime's 30 s limit", async () => {
  const c = pausedClient();
  await until(async () => c.text().startsWith("HTTP/1.1 200"));
  const cport = c.s.localPort!; // read once: it is undefined after the socket is destroyed
  expect(serverSideState(cport)).toBe("01"); // the server's end is open while the stream is
  const logFrom = serverLog().length;
  await flood("s-cf-never");
  // The clock starts at the server's own close decision (from its log), not when the flood ended: the close comes part-way through the
  // flood, and a timer started after it let the end come 17.5 s after the close with the hold doubled and still pass.
  await until(async () => closeTimes(serverLog(), logFrom).length > 0, 10000);
  const tClose = closeTimes(serverLog(), logFrom)[0];
  // the client never resumes; its own socket would never show the server's end, so the server's side is read from the kernel table
  await until(async () => serverSideState(cport) !== "01", 25000).catch((e) => { throw new Error(`${e.message}; kernel rows: ${rawRows(cport)}`); });
  const afterClose = Date.now() - tClose;
  // Stated bound: the hold time (10 s) plus 3 s after the close. No lower bound on the time (the runtime counts idle time from the last
  // byte the kernel took, which can be before the close); the hold in force is read from the server's log: a hold of 1 s (mutant M07) logs 1.
  expect(idleTimesSet(serverLog(), logFrom), "per-request idle time the server set for the closed stream").toEqual([10]);
  expect(afterClose, "end came more than 3 s after the hold time").toBeLessThan(13_000);
}, 90000);
