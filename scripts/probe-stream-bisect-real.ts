// Probe 5: the real apps/observability/server.ts, with the steps of the failing test added one at a time, to find the step after which
// controller.close() no longer ends the client socket. Run: bun scripts/probe-stream-bisect-real.ts   (about 3 minutes)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, release as osRelease } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { testEnv, freePort, until } from "../tests/harness";

const words = (n: number) => "ab ".repeat(Math.ceil(n / 3));
const TOKEN = "stream-limits-token-1234567890", OTHER = "stream-limits-other-1234567890";
type Step = { name: string; gateEnv: boolean; prelude: boolean; testClient: boolean; resumeAtOnce: boolean; testPost: boolean };
const base: Step = { name: "", gateEnv: false, prelude: false, testClient: false, resumeAtOnce: false, testPost: false };
const STEPS: Step[] = [
  { ...base, name: "R0 plain (as probe 4, 3.5 s wait, then resume)" },
  { ...base, name: "R1 + resume right after the posts, as the test does", resumeAtOnce: true },
  { ...base, name: "R2 + the test's gate and read-only token env", resumeAtOnce: true, gateEnv: true },
  { ...base, name: "R3 + the test's prelude (3 streams opened and destroyed first)", resumeAtOnce: true, gateEnv: true, prelude: true },
  { ...base, name: "R4 + the test's client (pause, write, resume, pause at 300 ms)", resumeAtOnce: true, gateEnv: true, prelude: true, testClient: true },
  { ...base, name: "R5 + the test's POST body (session s-stream)", resumeAtOnce: true, gateEnv: true, prelude: true, testClient: true, testPost: true },
];

function client(port: number, token: string, testClient: boolean) {
  const s = connect({ host: "127.0.0.1", port });
  let bytes = 0, text = "", ended = false, how = "";
  s.on("error", (e) => { ended = true; how += ` error:${(e as any).code}`; });
  s.on("end", () => { ended = true; how += " end"; });
  s.on("close", () => { ended = true; how += " close"; });
  if (testClient) s.pause();
  s.on("data", (d) => { bytes += d.length; text += d.toString(); });
  s.write(`GET /events/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
  if (testClient) s.resume();
  setTimeout(() => s.pause(), 300);
  return { s, bytes: () => bytes, text: () => text, ended: () => ended, how: () => how.trim() };
}

async function run(st: Step): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "obs-probe-"));
  const port = freePort();
  const extra: Record<string, string> = { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_STREAM_HEARTBEAT_MS: "400", OBS_MAX_STREAMS: "5", OBS_MAX_STREAMS_PER_TOKEN: "3", OBS_STREAM_QUEUE_BYTES: "262144" };
  if (st.gateEnv) Object.assign(extra, { OBS_AUTH_TOKEN_READ_ONLY: OTHER, OBS_MAX_IN_FLIGHT: "8", OBS_MAX_IN_FLIGHT_PER_CLIENT: "5" });
  const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env: testEnv(dir, extra) });
  const base = `http://127.0.0.1:${port}`;
  try {
    await until(async () => (await fetch(`${base}/health`)).ok);
    if (st.prelude) {
      await until(async () => {
        const cs = [1, 2, 3].map(() => client(port, TOKEN, st.testClient));
        await Bun.sleep(400);
        const ok = cs.every((c) => c.text().startsWith("HTTP/1.1 200"));
        for (const c of cs) c.s.destroy();
        return ok;
      }, 30000);
    }
    const c = client(port, TOKEN, st.testClient);
    await until(async () => c.text().startsWith("HTTP/1.1 200"));
    for (let i = 1; i <= 300; i++) {
      const body = st.testPost
        ? { event_id: `ev-${i}-${Math.random()}`, type: "custom", session_id: "s-stream", seq: i, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { filler: words(30_000) } }
        : { event_id: `p-${i}-${Math.random()}`, type: "custom", session_id: "s", seq: i, ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { filler: words(30_000) } };
      const r = await fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([body]) });
      await r.body?.cancel();
    }
    if (!st.resumeAtOnce) await Bun.sleep(3500);
    const received = c.bytes();
    c.s.resume();
    const t0 = Date.now();
    while (Date.now() - t0 < 15_000 && !c.ended()) await Bun.sleep(50);
    const frame = c.text().includes("event: closed") ? "seen" : "NOT seen";
    const out = c.ended() ? `ENDED after ${Date.now() - t0} ms (${c.how()})` : "NOT ENDED within 15 s";
    c.s.destroy();
    return `${out}; at resume received=${received}, finally ${c.bytes()}, closing frame ${frame}`;
  } finally { proc.kill(); rmSync(dir, { recursive: true, force: true }); }
}

console.log(`bun ${Bun.version} ${process.platform} ${osRelease()}`);
for (const st of STEPS) console.log(st.name.padEnd(66), await run(st));
