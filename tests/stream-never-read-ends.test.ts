// Review 6, finding 3. A client that has stopped reading and never reads again must have its socket ended by the server itself, within
// the hold time (OBS_CLOSED_STREAM_IDLE_S, 6 s here) plus a margin, long before the runtime's own 30 s idle limit. The end is the
// socket's, read from the kernel table of this machine (a paused client cannot see the server's end itself), not the chunk terminator,
// which is written with the closing frame whether or not the socket is then ended. It needs the default budget: with a small one every byte
// fits in the kernel buffers, the response finishes at once and the server closes the socket without any idle timer. Removing the line that sets the per-request idle time
// (mutation S7) leaves the socket open for 30 s and fails this test.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { testEnv, freePort, until, collectStderr, closeTimes, idleTimesSet } from "./harness";

const TOKEN = "never-read-ends-token-1234567890";
let dir: string, proc: ReturnType<typeof Bun.spawn>, port: number, base: string, serverLog: () => string;
let client: Socket | null = null;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-never-read-"));
  port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_CLOSED_STREAM_IDLE_S: "6", OBS_STREAM_HEARTBEAT_MS: "400", OBS_DEBUG_STREAM: "1" });
  proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "pipe", env });
  serverLog = collectStderr(proc);
  base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/health`)).ok);
}, 30000);
afterAll(() => { client?.destroy(); proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

/** State of the server's end of a connection from the kernel table: "01" is ESTABLISHED; null means the entry is gone. */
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

test("a paused client that never reads again has its socket ended by the server within 7.6 s of the server's own close decision (hold 6 s plus 1.6 s; the idle time set is 6; far below the 30 s runtime limit)", async () => {
  const s = connect({ host: "127.0.0.1", port });
  client = s;
  let text = "";
  s.on("error", () => {}); s.on("close", () => {});
  s.on("data", (d) => { text += d.toString(); });
  s.pause();
  s.write(`GET /events/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`);
  s.resume();
  setTimeout(() => s.pause(), 300);
  await until(async () => text.startsWith("HTTP/1.1 200"));
  const cport = s.localPort!; // read once: the property is undefined after the socket is destroyed, which a server-side end can cause
  expect(serverSideState(cport)).toBe("01");
  for (let i = 1; i <= 170; i++) { // 170 x 30 KB: over the default 4 MB budget, and more than the kernel socket buffers hold, so bytes wait inside the server
    const r = await fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `nr-${i}`, type: "custom", session_id: "s-nr", seq: i, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { f: "ab ".repeat(10_000) } }]) });
    await r.body?.cancel();
  }
  await until(async () => closeTimes(serverLog()).length > 0, 10000);
  const tClose = closeTimes(serverLog())[0]; // the server's own close decision, from its log: not the end of the flood
  await until(async () => serverSideState(cport) !== "01", 12000).catch((e) => { throw new Error(`${e.message}; kernel rows: ${rawRows(cport)}`); }); // the server's side leaves ESTABLISHED (it shut the socket down)
  const afterClose = Date.now() - tClose;
  // Stated bound: the hold time (6 s) plus 1.6 s after the close. There is no lower bound on the time: the runtime counts idle time from
  // the last byte the kernel took, which can be well before the close, so the end can come soon after it. The hold actually in force
  // is read from the server's log instead: with the idle time doubled (mutant M08) the end comes at about the last byte the kernel took plus 12 s, past the bound.
  expect(idleTimesSet(serverLog()), "per-request idle time the server set for the closed stream").toEqual([6]);
  expect(afterClose, "end came more than 1.6 s after the hold time").toBeLessThan(7_600);
}, 60000);
