// Finding 2: the host agent is never held up by a slow or silent intake, and an emit does not reread the whole buffer.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../extension/pi-observability";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

type Handler = (event: any, ctx: any) => Promise<void> | void;

/** Bytes this process has asked the kernel to read so far (rchar in /proc/self/io, counted by every read, pread and the like). An emit that
 *  reread the waiting buffer would add its whole size per emit, however fast or loaded the machine is. */
const bytesRead = () => Number(/^rchar:\s*(\d+)/m.exec(readFileSync("/proc/self/io", "utf8"))?.[1] ?? NaN);

async function drive(emits: number, env: Record<string, string> = {}, seedBytes = 0) {
  const d = mkdtempSync(join(tmpdir(), "obs-emit-")); roots.push(d);
  if (seedBytes > 0) { // a buffer that already holds captures, as after a long outage
    const dir = join(d, "state", "capture-buffer");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const line = JSON.stringify({ producer_id: "pi-extension", producer_epoch: 1, seq: 1, payload: { filler: "x".repeat(260) } }) + "\n";
    writeFileSync(join(dir, "pi-extension.ndjson"), line.repeat(Math.ceil(seedBytes / line.length)), { mode: 0o600 });
  }
  let requests = 0, aborted = 0;
  // a local server that takes every request and never answers
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    if (new URL(req.url).pathname === "/health") return new Response("ok");
    requests++;
    req.signal.addEventListener("abort", () => { aborted++; });
    return new Promise<Response>(() => {});
  } });
  const handlers = new Map<string, Handler>();
  const saved: Record<string, string | undefined> = {};
  const all = { OBS_LOCAL_STATE: join(d, "state"), OBS_SERVER_URL: `http://127.0.0.1:${srv.port}`, OBS_AUTH_TOKEN: "token-for-the-emit-time-test", ...env };
  for (const [k, v] of Object.entries(all)) { saved[k] = process.env[k]; process.env[k] = v; }
  const pi: any = { registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {}, on: (n: string, h: Handler) => handlers.set(n, h), version: "1.0.0" };
  const times: number[] = [];
  let inodeBefore: Record<string, number> = {}, sizeBefore = 0, readDuringEmits = 0;
  try {
    extension(pi);
    const ctx = { cwd: join(d, "work"), sessionManager: { getSessionId: () => "session-emit", getSessionFile: () => undefined }, model: { provider: "p", id: "m" }, ui: { notify: () => {} } };
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    const bufDir0 = join(d, "state", "capture-buffer");
    const inodes = () => { const m: Record<string, number> = {}; try { for (const f of readdirSync(bufDir0)) m[f] = statSync(join(bufDir0, f)).ino; } catch { /* none */ } return m; };
    const sizeNow = () => { let n = 0; try { for (const f of readdirSync(bufDir0)) n += statSync(join(bufDir0, f)).size; } catch { /* none */ } return n; };
    inodeBefore = inodes(); sizeBefore = sizeNow();
    const readBefore = bytesRead();
    for (let i = 0; i < emits; i++) {
      const c0 = process.cpuUsage();
      await handlers.get("turn_start")?.({ turnIndex: i }, ctx);
      const c = process.cpuUsage(c0);
      times.push((c.user + c.system) / 1000); // process CPU in milliseconds: it does not move with a loaded machine the way wall time does
      if (i % 20 === 19) await Bun.sleep(1); // a real agent yields between events; timers and the send get their turn
    }
    readDuringEmits = bytesRead() - readBefore;
    const bufDir = join(d, "state", "capture-buffer");
    let bytes = 0; try { for (const f of readdirSync(bufDir)) bytes += statSync(join(bufDir, f)).size; } catch { /* none */ }
    const inodeAfter = (() => { const m: Record<string, number> = {}; try { for (const f of readdirSync(bufDir)) m[f] = statSync(join(bufDir, f)).ino; } catch { /* none */ } return m; })();
    return { times, inodeBefore, inodeAfter, sizeBefore, readDuringEmits, requests, aborted, bytes, wait: async (ms: number) => { await Bun.sleep(ms); return { requests, aborted }; } };
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    // the server is stopped by the caller through wait(); left to the test process end otherwise
    setTimeout(() => srv.stop(true), 2500);
  }
}

test("an emit only appends while the intake never answers, with a large buffer already waiting", async () => {
  const r = await drive(150, { OBS_SEND_TIMEOUT_MS: "300" }, 1_300_000);
  expect(r.bytes).toBeGreaterThan(1_300_000);        // the buffer really was that large
  // No time bound (review 4, finding 10; review 6, finding 4): an emit that rewrote the waiting 1.3 MB would replace the file (new inode) or grow it
  // by more than the lines appended; an emit that reread the buffer is caught by the bytes the process read (rchar), a count that does not move with the machine's load either. That no count runs on the emit path is tested in review4-emit-limit.
  expect(Object.keys(r.inodeBefore).length).toBeGreaterThan(0);
  for (const [f, ino] of Object.entries(r.inodeBefore)) expect(r.inodeAfter[f]).toBe(ino);
  expect(r.bytes - r.sizeBefore).toBeLessThan(150 * 4096);
  // Bytes read by the process while the 150 emits ran (measured 0.32 MB: sends, responses, timers). One reread of the waiting 1.3 MB buffer,
  // by a single emit, already goes past this bound; a reread on every emit would read about 195 MB.
  expect(Number.isFinite(r.readDuringEmits)).toBe(true);
  expect(r.readDuringEmits).toBeLessThan(1_300_000);
}, 120_000);

test("a send that never completes is aborted, and after repeated failures the circuit stops further tries for a while", async () => {
  const r = await drive(120, { OBS_SEND_TIMEOUT_MS: "200", OBS_CIRCUIT_MS: "60000" });
  const seen = await r.wait(2500);
  expect(seen.requests).toBeGreaterThan(0);
  expect(seen.aborted).toBeGreaterThan(0);          // the timeout cut the request
  expect(seen.requests).toBeLessThanOrEqual(5);     // not a try per emit
}, 60_000);
