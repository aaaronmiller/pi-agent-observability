// Review 7, finding 3. Every event frame carries an `id:` (the event's row number in the store, which only grows), and a stream opened
// with a Last-Event-ID header first replays the stored events after that id (the filters of the new stream apply), then goes live with
// no duplicate and no gap. A replay larger than the stream budget stops at the budget and the stream is closed with a closing frame;
// reconnecting with the last id received carries on, so a client that always reconnects with its last id loses nothing.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnv, freePort, until } from "./harness";

const TOKEN = "stream-resume-token-1234567890";
let dir: string, proc: ReturnType<typeof Bun.spawn>, port: number, base: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-resume-"));
  port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_STREAM_QUEUE_BYTES: "20000", OBS_CLOSED_STREAM_IDLE_S: "1" });
  proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env });
  base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/health`)).ok);
}, 30000);
afterAll(() => { proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

let counter = 0;
async function post(session: string, n: number, filler = "") {
  const evs = Array.from({ length: n }, () => { counter++; return { event_id: `res-${counter}`, type: "custom", session_id: session, seq: counter, ts: "2026-11-28T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: { n: counter, filler } }; });
  const r = await fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(evs) });
  await r.body?.cancel();
  return evs.map((e) => e.event_id);
}

type Frame = { id?: string; event?: string; data?: string };
/** Opens a stream, reads frames until `until` says stop (or the server ends it), then cancels. */
async function readStream(query: string, headers: Record<string, string>, stop: (frames: Frame[]) => boolean, ms = 5000): Promise<Frame[]> {
  const ctl = new AbortController();
  const res = await fetch(`${base}/events/stream${query}`, { headers: { authorization: `Bearer ${TOKEN}`, ...headers }, signal: ctl.signal });
  const frames: Frame[] = [];
  const dec = new TextDecoder();
  let buf = "";
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const reader = res.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const raw = buf.slice(0, i); buf = buf.slice(i + 2);
        const f: Frame = {};
        for (const line of raw.split("\n")) { const m = /^(id|event|data): ?(.*)$/.exec(line); if (m) (f as any)[m[1]] = m[2]; }
        if (f.event || f.id) frames.push(f);
      }
      if (stop(frames)) break;
    }
  } catch { /* aborted */ } finally { clearTimeout(timer); ctl.abort(); }
  return frames;
}
const evFrames = (fs: Frame[]) => fs.filter((f) => f.event === "event");
const eventIds = (fs: Frame[]) => evFrames(fs).map((f) => JSON.parse(f.data!).event_id as string);

test("each live event frame carries an id that grows", async () => {
  const got = readStream("?session_id=s-live", {}, (fs) => evFrames(fs).length >= 3);
  await Bun.sleep(300);
  await post("s-live", 3);
  const fs = await got;
  const ids = evFrames(fs).map((f) => Number(f.id));
  expect(ids.length).toBe(3);
  expect(ids.every((n) => Number.isSafeInteger(n) && n > 0)).toBe(true);
  expect(ids[1]).toBeGreaterThan(ids[0]); expect(ids[2]).toBeGreaterThan(ids[1]);
  expect(fs.find((f) => f.event === "hello")?.id, "the hello frame carries no id").toBeUndefined();
});

test("a reconnect with Last-Event-ID replays exactly the events missed, then goes live with no duplicate", async () => {
  const first = readStream("?session_id=s-gap", {}, (fs) => evFrames(fs).length >= 2);
  await Bun.sleep(300);
  await post("s-gap", 2);
  const seen = await first;
  const last = evFrames(seen).at(-1)!.id!;
  const missed = await post("s-gap", 3); // while no stream is open
  const other = await post("s-other", 2); // another session: not replayed to a session stream
  const second = readStream("?session_id=s-gap", { "last-event-id": last }, (fs) => eventIds(fs).length >= 5);
  await Bun.sleep(500);
  const live = await post("s-gap", 2);
  const fs = await second;
  expect(eventIds(fs)).toEqual([...missed, ...live]);
  expect(other.length).toBe(2);
  const ids = evFrames(fs).map((f) => Number(f.id));
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toEqual([...ids].sort((a, b) => a - b));
  expect(Number(evFrames(fs)[0].id)).toBeGreaterThan(Number(last));
});

test("a Last-Event-ID that is not a whole number replays nothing and the stream still opens", async () => {
  await post("s-bad", 1);
  const fs = await readStream("?session_id=s-bad", { "last-event-id": "abc" }, () => false, 1200);
  expect(fs.some((f) => f.event === "hello")).toBe(true);
  expect(evFrames(fs).length).toBe(0);
});

test("a replay larger than the stream budget stops at it, closes with a closing frame, and reconnecting with the last id loses nothing", async () => {
  const filler = "ab ".repeat(1000); // words: a long run of one character would be scrubbed as a blob
  const all = await post("s-big", 20, filler); // about 60 KB against a 20 KB budget
  let last = "0";
  const got: string[] = [];
  let rounds = 0, closedRounds = 0;
  while (got.length < all.length && rounds++ < 12) {
    const fs = await readStream("?session_id=s-big", { "last-event-id": last }, (f) => f.some((x) => x.event === "closed"), 4000);
    const evs = evFrames(fs);
    if (fs.some((x) => x.event === "closed")) closedRounds++;
    expect(evs.length, "each round makes progress").toBeGreaterThan(0);
    for (const f of evs) { got.push(JSON.parse(f.data!).event_id); last = f.id!; }
  }
  expect(got).toEqual(all);
  expect(closedRounds, "the replay was cut at the budget at least once").toBeGreaterThan(0);
}, 60000);
