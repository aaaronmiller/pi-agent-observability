// Review 4, finding 2: a hook never waits for the store. With the server silent or down it sends once, within its deadline, and ends;
// what was not taken stays in the buffer for the next hook.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObsClient } from "../adapters/shared/obs-client";
import { ProducerState, SeqSource } from "../adapters/shared/producer-state";
import { freePort, testEnv, until } from "./harness";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-r4h-")); roots.push(d); return d; };
const silentServer = () => {
  let requests = 0; const arrived: number[] = []; const gone: number[] = [];
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) { requests++; arrived.push(Date.now()); req.signal.addEventListener("abort", () => gone.push(Date.now())); return new Promise<Response>(() => {}); } });
  return { srv, count: () => requests, arrived, gone };
};

test("drain with a deadline sends once to a server that never answers, gives up at the deadline and keeps every event", async () => {
  const d = dir();
  const { srv, count } = silentServer();
  try {
    const c = new ObsClient({ session_id: "s", cwd: "/w", pool: "claude-code", tags: [] }, `http://127.0.0.1:${srv.port}`, "t", new SeqSource("p-hook", new ProducerState(join(d, "state"))), join(d, "buf"));
    for (let i = 0; i < 3; i++) c.emit("custom", { custom_type: "x", data: i });
    const t0 = Date.now();
    await c.drain(30);
    expect(Date.now() - t0).toBeLessThan(2000); // before the fix a send waited the whole 5 s request timeout
    expect(count()).toBe(1);                      // one try, no retry loop
    expect(c.buffered()).toBe(3);                 // nothing dropped
  } finally { srv.stop(true); }
}, 30_000);

test("drain with a deadline and a dead port makes one try and returns at once", async () => {
  const d = dir();
  const c = new ObsClient({ session_id: "s", cwd: "/w", pool: "claude-code", tags: [] }, `http://127.0.0.1:${freePort()}`, "t", new SeqSource("p-hook", new ProducerState(join(d, "state"))), join(d, "buf"));
  c.emit("custom", { custom_type: "x", data: 1 });
  const t0 = Date.now();
  await c.drain(30);
  expect(Date.now() - t0).toBeLessThan(150); // no 200 ms pause between tries
  expect(c.buffered()).toBe(1);
}, 30_000);

test("the Claude Code hook ends with the server silent (before the fix it never ended), and the events stay buffered", async () => {
  const d = dir();
  const { srv, count } = silentServer();
  const stateDir = join(d, "state", "local");
  try {
    const env = testEnv(d, { OBS_SERVER_URL: `http://127.0.0.1:${srv.port}`, OBS_HOOK_TIMING: "1" });
    const p = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "adapters/claude-code.ts")], { stdin: Bun.file(join(import.meta.dir, "fixtures/hooks/claude-tool.json")), stdout: "pipe", stderr: "pipe", env });
    const t0 = Date.now();
    const done = await Promise.race([p.exited, Bun.sleep(25_000).then(() => "hung")]);
    if (done === "hung") p.kill();
    expect(done).toBe(0);
    // By default the hook makes no request of its own: it appends and starts the background drainer, so it ends well before any request could.
    expect(Date.now() - t0).toBeLessThan(5000);
    const bufDir = join(stateDir, "capture-buffer");
    expect(existsSync(bufDir)).toBe(true);
    const file = readdirSync(bufDir).find((f) => f.endsWith(".ndjson"))!;
    expect(readFileSync(join(bufDir, file), "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(1);
    // The drainer, not the hook, makes the request; it records itself so the next hook does not start another.
    await until(async () => count() > 0, 10_000);
    const rec = JSON.parse(readFileSync(join(stateDir, "drainer", "state.json"), "utf8").split("\n")[0]);
    expect(rec.pid).toBeGreaterThan(0);
    try { process.kill(rec.pid, "SIGKILL"); } catch { /* it already ended */ }
  } finally { srv.stop(true); }
}, 60_000);
