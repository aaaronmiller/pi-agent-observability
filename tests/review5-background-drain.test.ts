// Review 5 (2026-12-10): a hook behind a tunnel never delivered. The in-hook deadline was 30 ms and a tunnel round trip is 70 to 150 ms,
// and a store that answered 200 while refusing every event had its batch acknowledged anyway. The hook now appends and starts a
// background drainer; only events the store says it took leave the buffer.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObsClient, judgeAnswer } from "../adapters/shared/obs-client";
import { ProducerState, SeqSource } from "../adapters/shared/producer-state";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { testEnv, until } from "./harness";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-r5-")); roots.push(d); return d; };
const hook = join(import.meta.dir, "..", "adapters/claude-code.ts");
const drain = join(import.meta.dir, "..", "adapters/drain.ts");
const toolJson = join(import.meta.dir, "fixtures/hooks/claude-tool.json");

const batchOf = (n: number) => Array.from({ length: n }, (_, i) => ({ producer_id: "p", producer_epoch: 1, seq: i + 1 })) as Record<string, any>[];

test("judgeAnswer takes only what the store's receipt says it took", () => {
  const b = batchOf(4);
  expect(judgeAnswer(b, JSON.stringify({ accepted: 4, ignored: 0, refused: [] })).taken.length).toBe(4);
  expect(judgeAnswer(b, JSON.stringify({ accepted: 1, ignored: 2, refused: [{ index: 3, source: "s", refusal_reason: "invalid_event" }] })).taken.length).toBe(4);
  const whole = judgeAnswer(b, JSON.stringify({ accepted: 0, ignored: 0, refused: b.map((_, index) => ({ index, source: "s", refusal_reason: "invalid_event" })) }));
  expect(whole.taken.length).toBe(0);
  expect(whole.note).toContain("invalid_event");
  // The Big Surface store of 2026-11-22 answered 200 with this and took nothing.
  expect(judgeAnswer(b, JSON.stringify({ ingested: 0, rejected: ["unknown", "unknown", "unknown", "unknown"] })).taken.length).toBe(0);
  expect(judgeAnswer(b, JSON.stringify({ ingested: 4, rejected: [] })).taken.length).toBe(4);
  expect(judgeAnswer(b, "{}").taken.length).toBe(0);
  expect(judgeAnswer(b, "not json").taken.length).toBe(0);
});

test("a store that answers 200 and refuses everything leaves the buffer whole", async () => {
  const d = dir();
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ingested: 0, rejected: ["unknown"] }) });
  try {
    const c = new ObsClient({ session_id: "s", cwd: "/w", pool: "claude-code", tags: [] }, `http://127.0.0.1:${srv.port}`, "t", new SeqSource("p-r5", new ProducerState(join(d, "state"))), join(d, "buf"));
    for (let i = 0; i < 5; i++) c.emit("custom", { custom_type: "x", data: i });
    expect(await c.step()).toBe("failed");
    expect(c.buffered()).toBe(5);
  } finally { srv.stop(true); }
}, 30_000);

test("the hook returns at once against a slow store and the drainer delivers every event", async () => {
  const d = dir();
  const store = openEventStore(join(d, "store", "events.sqlite"));
  // Each answer takes 150 ms: five times the old in-hook deadline.
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { await Bun.sleep(150); return Response.json(ingestBatch(store, await req.json(), { now: () => "2026-12-10T10:00:00.000Z" })); } });
  const env = testEnv(d, { OBS_SERVER_URL: `http://127.0.0.1:${srv.port}`, OBS_AUTH_TOKEN: "test-token-not-a-credential", OBS_DRAIN_LINGER_MS: "800" });
  try {
    const p = Bun.spawn(["bun", "run", hook], { stdin: Bun.file(toolJson), stdout: "pipe", stderr: "pipe", env });
    expect(await p.exited).toBe(0);
    await until(async () => store.countEvents() >= 1, 15_000);
    await until(async () => {
      const st = JSON.parse(readFileSync(join(d, "state", "local", "drainer", "state.json"), "utf8").split("\n")[0]);
      return st.pid === 0; // the drainer has left: buffer empty
    }, 15_000);
    expect(store.countEvents()).toBe(1);
  } finally { srv.stop(true); }
}, 60_000);

test("the drainer sends a backlog in batches and leaves when the buffer is empty", async () => {
  const d = dir();
  const store = openEventStore(join(d, "store", "events.sqlite"));
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { return Response.json(ingestBatch(store, await req.json(), { now: () => "2026-12-10T10:00:00.000Z" })); } });
  const env = testEnv(d, { OBS_SERVER_URL: `http://127.0.0.1:${srv.port}`, OBS_AUTH_TOKEN: "test-token-not-a-credential", OBS_DRAIN_LINGER_MS: "500" });
  try {
    const c = new ObsClient({ session_id: "s", cwd: "/w", pool: "claude-code", tags: [] }, `http://127.0.0.1:${srv.port}`, "t", new SeqSource("claude-code", new ProducerState(join(d, "state", "local"))), join(d, "state", "local", "capture-buffer"));
    for (let i = 0; i < 130; i++) c.emit("custom", { custom_type: "x", data: i });
    const p = Bun.spawn(["bun", "run", drain], { stdout: "pipe", stderr: "pipe", env });
    expect(await Promise.race([p.exited, Bun.sleep(30_000).then(() => "hung")])).toBe(0);
    expect(store.countEvents()).toBe(130);
    expect(c.buffered()).toBe(0);
  } finally { srv.stop(true); }
}, 60_000);

test("against a store that refuses everything the drainer gives up after three tries, keeps the backlog and cools down", async () => {
  const d = dir();
  let requests = 0;
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { requests++; return Response.json({ ingested: 0, rejected: ["unknown"] }); } });
  const env = testEnv(d, { OBS_SERVER_URL: `http://127.0.0.1:${srv.port}`, OBS_AUTH_TOKEN: "test-token-not-a-credential", OBS_DRAIN_COOLDOWN_MS: "60000" });
  try {
    const c = new ObsClient({ session_id: "s", cwd: "/w", pool: "claude-code", tags: [] }, `http://127.0.0.1:${srv.port}`, "t", new SeqSource("claude-code", new ProducerState(join(d, "state", "local"))), join(d, "state", "local", "capture-buffer"));
    for (let i = 0; i < 20; i++) c.emit("custom", { custom_type: "x", data: i });
    await Bun.sleep(600); // this process's own client makes its one timed send; the count below starts after it
    const base = requests;
    const p = Bun.spawn(["bun", "run", drain], { stdout: "pipe", stderr: "pipe", env });
    expect(await Promise.race([p.exited, Bun.sleep(30_000).then(() => "hung")])).toBe(0);
    expect(requests - base).toBe(3);
    expect(c.buffered()).toBe(20);
    const st = JSON.parse(readFileSync(join(d, "state", "local", "drainer", "state.json"), "utf8").split("\n")[0]);
    expect(st.pid).toBe(0);
    expect(st.cooldown_until_ms).toBeGreaterThan(Date.now());
    // A second drainer started during the cool-down does nothing.
    const p2 = Bun.spawn(["bun", "run", drain], { stdout: "pipe", stderr: "pipe", env });
    expect(await p2.exited).toBe(0);
    expect(requests - base).toBe(3);
  } finally { srv.stop(true); }
}, 60_000);
