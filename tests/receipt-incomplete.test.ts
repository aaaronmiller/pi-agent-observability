// 2026-12-17, from an independent review: a 200 whose receipt did not account for the whole batch still emptied the buffer.
// `{"accepted":1,"ignored":0,"refused":[]}` for 50 events acknowledged all 50, and 49 lost their only copy. A receipt now has to
// account for every event sent, each exactly once: accepted + ignored + refused make the batch, the counts are whole and not
// negative, and every refusal names a different event of the batch. Anything else takes nothing; the events are sent again and the
// store ignores the ones it already holds. The Pi extension, which took any 200 as a receipt, judges the answer the same way.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureBuffer } from "../adapters/shared/buffer";
import { ObsClient, judgeAnswer } from "../adapters/shared/obs-client";
import { ProducerState, SeqSource } from "../adapters/shared/producer-state";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import extension from "../extension/pi-observability";
import { until } from "./harness";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-receipt-")); roots.push(d); return d; };

/** One event as an adapter leaves it in the buffer. */
const eventAt = (i: number, over: Record<string, unknown> = {}) => ({
  locator: `claude-code:sess#${i}`, envelope_version: "1", producer_id: "p-receipt", producer_epoch: 7, seq: i, source: "claude-code",
  machine_id: "machine-test", harness: "claude-code", session_id: "sess", occurred_at: new Date(Date.parse("2026-12-17T08:00:00.000Z") + i * 1000).toISOString(),
  kind: "discovery", name: "tool.end", payload: { n: i }, ...over,
});
const batchOf = (n: number) => Array.from({ length: n }, (_, i) => eventAt(i)) as Record<string, any>[];
const refusal = (index: unknown) => ({ index, source: "claude-code", refusal_reason: "invalid_event" });

test("a receipt that accounts for 1 of 50 events takes nothing", () => {
  const v = judgeAnswer(batchOf(50), '{"accepted":1,"ignored":0,"refused":[]}');
  expect(v.taken.length).toBe(0);
  expect(v.note).toContain("events kept");
});

test("a receipt whose counts or refusals do not make the batch takes nothing", () => {
  const b = batchOf(50);
  const incomplete: [string, string][] = [
    ["one short", JSON.stringify({ accepted: 49, ignored: 0, refused: [] })],
    ["one over", JSON.stringify({ accepted: 51, ignored: 0, refused: [] })],
    ["short, and no ignored count", JSON.stringify({ accepted: 1, refused: [] })],
    ["an ignored count that is text", JSON.stringify({ accepted: 47, ignored: "3", refused: [] })],
    ["a negative count", JSON.stringify({ accepted: -1, ignored: 51, refused: [] })],
    ["counts that are not whole", JSON.stringify({ accepted: 49.5, ignored: 0.5, refused: [] })],
    ["a count past any number", '{"accepted":1e400,"ignored":0,"refused":[]}'],
    ["one event refused twice", JSON.stringify({ accepted: 48, ignored: 0, refused: [refusal(3), refusal(3)] })],
    ["a refusal of an event that was not sent", JSON.stringify({ accepted: 49, ignored: 0, refused: [refusal(50)] })],
    ["a refusal before the first event", JSON.stringify({ accepted: 49, ignored: 0, refused: [refusal(-1)] })],
    ["a refusal that names no event", JSON.stringify({ accepted: 49, ignored: 0, refused: [{ source: "claude-code", refusal_reason: "invalid_event" }] })],
    ["a refusal that is not a record", JSON.stringify({ accepted: 49, ignored: 0, refused: [null] })],
    ["a refusal whose index is text", JSON.stringify({ accepted: 49, ignored: 0, refused: [refusal("3")] })],
    ["a refusal whose index is not whole", JSON.stringify({ accepted: 49, ignored: 0, refused: [refusal(1.5)] })],
  ];
  for (const [what, body] of incomplete) expect({ what, taken: judgeAnswer(b, body).taken.length }).toEqual({ what, taken: 0 });
});

test("a receipt that accounts for every event still takes the batch", () => {
  const b = batchOf(50);
  const complete: [string, unknown][] = [
    ["all stored", { accepted: 50, ignored: 0, refused: [] }],
    ["all repeats", { accepted: 0, ignored: 50, refused: [] }],
    ["stored, repeated and refused", { accepted: 47, ignored: 2, refused: [refusal(7)] }],
    ["no ignored count, all stored", { accepted: 50, refused: [] }],
  ];
  for (const [what, body] of complete) expect({ what, taken: judgeAnswer(b, JSON.stringify(body)).taken.length }).toEqual({ what, taken: 50 });
  // A batch refused whole is still kept (the store may be mended), and the reasons are still named.
  const whole = judgeAnswer(b, JSON.stringify({ accepted: 0, ignored: 0, refused: b.map((_, i) => refusal(i)) }));
  expect(whole.taken.length).toBe(0);
  expect(whole.note).toContain("invalid_event");
});

test("the bundled store's receipt accounts for every event of a mixed batch", () => {
  const store = openEventStore(join(dir(), "store", "events.sqlite"));
  // Stored, a repeat inside the batch, a malformed event, the same sequence carrying another event, and two more stored.
  const batch = [eventAt(0), eventAt(0), { envelope_version: "1" }, eventAt(0, { name: "tool.start" }), eventAt(1), eventAt(2)] as Record<string, any>[];
  const answer = ingestBatch(store, batch);
  expect(answer.accepted + answer.ignored + answer.refused.length).toBe(batch.length);
  expect(answer.refused.map((r) => r.index)).toEqual([2, 3]);
  expect(judgeAnswer(batch, JSON.stringify(answer)).taken.length).toBe(batch.length);
});

test("a store that answers 200 for 1 of 50 leaves all 50 in the buffer, and a later honest answer loses none", async () => {
  const d = dir();
  const store = openEventStore(join(d, "store", "events.sqlite"));
  let honest = false;
  // The faulty store keeps the first event of a batch and says so; the other 49 are in no count.
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { const list = await req.json() as unknown[]; return Response.json(ingestBatch(store, honest ? list : list.slice(0, 1))); } });
  try {
    const buf = new CaptureBuffer(join(d, "buf"), "p-receipt", { limitBytes: 50 * 1024 * 1024, machineId: "machine-test", lossEvent: (l) => ({ ...l }) });
    for (const e of batchOf(50)) buf.append(e);
    // The client only sends here (it never emits), so no timer of its own takes part.
    const c = new ObsClient({ session_id: "s", cwd: "/w", pool: "claude-code", tags: [] }, `http://127.0.0.1:${srv.port}`, "t", new SeqSource("p-receipt", new ProducerState(join(d, "state"))), join(d, "buf"));
    expect(c.buffered()).toBe(50);
    expect(await c.step()).toBe("failed");
    expect(store.countEvents()).toBe(1);
    expect(c.buffered()).toBe(50);
    honest = true;
    expect(await c.step()).toBe("ok");
    expect(c.buffered()).toBe(0);
    expect(store.countEvents()).toBe(50);
  } finally { srv.stop(true); }
}, 30_000);

test("the Pi extension keeps a batch the store's answer does not account for", async () => {
  const d = dir();
  const sent = new Set<string>();
  let answers = 0;
  const id = (e: any) => `${e.producer_id} ${e.producer_epoch} ${e.seq}`;
  // A store that answers 200 and always accounts for one event fewer than it was sent.
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    if (new URL(req.url).pathname === "/health") return new Response("ok");
    const list = await req.json() as any[];
    for (const e of list) sent.add(id(e));
    answers++;
    return Response.json({ accepted: Math.max(0, list.length - 1), ignored: 0, refused: [] });
  } });
  const handlers = new Map<string, (event: any, ctx: any) => Promise<void> | void>();
  const saved: Record<string, string | undefined> = {};
  const env = { OBS_LOCAL_STATE: join(d, "state"), OBS_SERVER_URL: `http://127.0.0.1:${srv.port}`, OBS_AUTH_TOKEN: "test-token-not-a-credential", OBS_CIRCUIT_MS: "60000" };
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  try {
    const pi: any = { registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {}, on: (n: string, h: any) => handlers.set(n, h), version: "1.0.0" };
    extension(pi);
    const ctx = { cwd: join(d, "work"), sessionManager: { getSessionId: () => "session-receipt", getSessionFile: () => undefined }, model: { provider: "p", id: "m" }, ui: { notify: () => {} } };
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    for (let i = 0; i < 12; i++) await handlers.get("turn_start")?.({ turnIndex: i }, ctx);
    await until(async () => answers >= 1, 15_000);
    await Bun.sleep(400); // the extension has read the answer by now
    expect(sent.size).toBeGreaterThan(0);
    const buf = new CaptureBuffer(join(d, "state", "capture-buffer"), "pi-extension", { limitBytes: 50 * 1024 * 1024, machineId: "machine-test", lossEvent: (l) => ({ ...l }) });
    const waiting = new Set(buf.peek(1000).map(id));
    // Every event the store was sent and did not account for still waits.
    expect([...sent].filter((k) => !waiting.has(k))).toEqual([]);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    srv.stop(true);
  }
}, 30_000);
