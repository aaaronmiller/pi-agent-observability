// Independent check 8 of the event stream server: replay (Last-Event-ID) edge cases. Each test starts its own server on a loopback port
// with its own temporary home, so each can set the stream limits it needs.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnv, freePort, until } from "./harness";

const TOKEN = "stream-review8-token-1234567890";
const cleanup: Array<() => void> = [];
afterAll(() => { for (const f of cleanup) { try { f(); } catch { /* gone */ } } });

type Frame = { id?: string; event?: string; data?: string };
type Srv = { base: string; post(session: string, n: number, opts?: { filler?: string; tags?: string[] }): Promise<string[]>; read(query: string, headers: Record<string, string>, stop: (f: Frame[]) => boolean, ms?: number): Promise<Frame[]>; status(query: string, headers?: Record<string, string>): Promise<number> };

async function start(extra: Record<string, string>): Promise<Srv> {
  const dir = mkdtempSync(join(tmpdir(), "obs-r8-"));
  const port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, ...extra });
  const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env });
  cleanup.push(() => { proc.kill(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://${extra.OBS_HOST === "::1" ? "[::1]" : "127.0.0.1"}:${port}`;
  await until(async () => (await fetch(`${base}/health`)).ok);
  let counter = 0;
  const post: Srv["post"] = async (session, n, opts = {}) => {
    const evs = Array.from({ length: n }, () => { counter++; return { event_id: `r8-${port}-${counter}`, type: "custom", session_id: session, seq: counter, ts: "2026-11-28T10:00:00.000Z", cwd: "", pool: "default", tags: opts.tags ?? [], payload: { n: counter, filler: opts.filler ?? "" } }; });
    const r = await fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(evs) });
    if (!r.ok) throw new Error(`post failed ${r.status}`);
    await r.body?.cancel();
    return evs.map((e) => e.event_id);
  };
  const read: Srv["read"] = async (query, headers, stop, ms = 5000) => {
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
  };
  const status: Srv["status"] = async (query, headers = {}) => {
    const ctl = new AbortController();
    try { const r = await fetch(`${base}/events/stream${query}`, { headers: { authorization: `Bearer ${TOKEN}`, ...headers }, signal: ctl.signal }); const s = r.status; ctl.abort(); return s; } catch { return 0; }
  };
  return { base, post, read, status };
}
const kinds = (fs: Frame[]) => fs.map((f) => f.event);
const evIds = (fs: Frame[]) => fs.filter((f) => f.event === "event").map((f) => JSON.parse(f.data!).event_id as string);
const closed = (fs: Frame[]) => fs.some((f) => f.event === "closed");
const WORDS = (bytes: number) => "ab ".repeat(Math.ceil(bytes / 3)); // words: a long run of one character would be scrubbed as a blob

test("finding 1: an event larger than the stream budget is replayed as a skipped frame that carries its id, and the reconnect makes progress", async () => {
  const s = await start({ OBS_STREAM_QUEUE_BYTES: "20000" });
  const a = await s.post("s-f1", 1);
  await s.post("s-f1", 1, { filler: WORDS(27000) });
  const tail = await s.post("s-f1", 2);
  const fs = await s.read("?session_id=s-f1", { "last-event-id": "0" }, (f) => evIds(f).length >= 3 || closed(f), 4000);
  expect(evIds(fs).slice(0, 1)).toEqual(a);
  const skipped = fs.filter((f) => f.event === "skipped");
  expect(skipped.length, "the big event is told as skipped").toBe(1);
  expect(Number(skipped[0].id), "and the skipped frame carries its id").toBeGreaterThan(0);
  expect(evIds(fs)).toEqual([...a, ...tail]);
  expect(kinds(fs).indexOf("skipped")).toBe(2); // hello, event, skipped, event, event
}, 30000);

test("finding 1: a live event larger than the stream budget is also told as a skipped frame with its id", async () => {
  const s = await start({ OBS_STREAM_QUEUE_BYTES: "20000" });
  const got = s.read("?session_id=s-f1-live", {}, (f) => f.some((x) => x.event === "skipped"), 4000);
  await Bun.sleep(300);
  await s.post("s-f1-live", 1, { filler: WORDS(27000) });
  const fs = await got;
  const sk = fs.find((f) => f.event === "skipped");
  expect(sk, "skipped frame arrived").toBeDefined();
  expect(Number(sk!.id)).toBeGreaterThan(0);
}, 30000);

test("finding 2: with ?tag= the tag is matched in the store, so untagged rows between the last id and the next tagged one do not end the replay", async () => {
  const s = await start({ OBS_REPLAY_MAX_EVENTS: "50" });
  const first = await s.post("s-f2", 1, { tags: ["wanted"] });
  await s.post("s-f2", 100);
  const later = await s.post("s-f2", 3, { tags: ["wanted"] });
  const one = await s.read("?session_id=s-f2&tag=wanted", { "last-event-id": "0" }, (f) => evIds(f).length >= 4, 4000);
  expect(evIds(one)).toEqual([...first, ...later]);
  const after = one.filter((f) => f.event === "event")[0].id!;
  const two = await s.read("?session_id=s-f2&tag=wanted", { "last-event-id": after }, (f) => evIds(f).length >= 3, 4000);
  expect(evIds(two)).toEqual(later);
}, 30000);

test("finding 2 (M25): a tag that no stored event carries replays nothing, and an event carrying other tags is not replayed", async () => {
  const s = await start({});
  await s.post("s-f2b", 2, { tags: ["other"] });
  const fs = await s.read("?session_id=s-f2b&tag=wanted", { "last-event-id": "0" }, () => false, 1000);
  expect(evIds(fs)).toEqual([]);
  const all = await s.read("?session_id=s-f2b&tag=other", { "last-event-id": "0" }, (f) => evIds(f).length >= 2, 3000);
  expect(evIds(all).length).toBe(2);
}, 30000);

test("M21/M26: with OBS_REPLAY_MAX_EVENTS set, a replay longer than it is cut with a closing frame, never silently, and the last id carries on", async () => {
  const s = await start({ OBS_REPLAY_MAX_EVENTS: "5" });
  const all = await s.post("s-m21", 12);
  let last = "0"; const got: string[] = []; let cuts = 0;
  for (let round = 0; round < 6 && got.length < all.length; round++) {
    const fs = await s.read("?session_id=s-m21", { "last-event-id": last }, (f) => closed(f), 3000);
    const evs = fs.filter((f) => f.event === "event");
    expect(evs.length, "exactly the cap per round, not one fewer or one more").toBe(Math.min(5, all.length - got.length));
    if (closed(fs)) cuts++;
    for (const f of evs) { got.push(JSON.parse(f.data!).event_id); last = f.id!; }
  }
  expect(got).toEqual(all);
  expect(cuts, "rounds that were cut said so").toBe(2);
}, 30000);

test("finding 4: streams closed because the replay or the budget was reached do not hold the per-credential slot, so a catching-up client is not refused", async () => {
  const s = await start({ OBS_MAX_STREAMS_PER_TOKEN: "2", OBS_STREAM_QUEUE_BYTES: "20000" });
  const all = await s.post("s-f4", 20, { filler: WORDS(3000) }); // about 60 KB against a 20 KB budget
  let last = "0"; const got: string[] = [];
  for (let round = 0; round < 8 && got.length < all.length; round++) {
    const fs = await s.read("?session_id=s-f4", { "last-event-id": last }, (f) => closed(f), 3000);
    const evs = fs.filter((f) => f.event === "event");
    expect(evs.length, `round ${round} was served, not refused`).toBeGreaterThan(0);
    for (const f of evs) { got.push(JSON.parse(f.data!).event_id); last = f.id!; }
  }
  expect(got).toEqual(all);
}, 60000);

test("finding 4: open streams still count toward the per-credential cap", async () => {
  const s = await start({ OBS_MAX_STREAMS_PER_TOKEN: "2" });
  const ctls = [new AbortController(), new AbortController()];
  for (const c of ctls) { const r = await fetch(`${s.base}/events/stream?session_id=s-f4b`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: c.signal }); expect(r.status).toBe(200); }
  expect(await s.status("?session_id=s-f4b")).toBe(503);
  for (const c of ctls) c.abort();
}, 30000);

test("finding 4 (security): a flood of replay-closing reconnects from one credential is still bounded, and Last-Event-ID alone grants nothing", async () => {
  const s = await start({ OBS_MAX_STREAMS_PER_TOKEN: "2", OBS_STREAM_QUEUE_BYTES: "20000", OBS_CLOSED_STREAM_IDLE_S: "30" });
  await s.post("s-f4c", 30, { filler: WORDS(3000) }); // every replay from id 0 is cut at the 20 KB budget
  let served = 0, refused = 0;
  for (let i = 0; i < 14; i++) {
    const fs = await s.read("?session_id=s-f4c", { "last-event-id": "0" }, (f) => closed(f), 2000);
    if (fs.some((f) => f.event === "hello")) served++; else refused++;
  }
  expect(served, "bounded at four times the per-credential cap (8 here), lingering for the whole hold").toBe(8);
  expect(refused).toBe(6);
  // Last-Event-ID that does not end a round is no allowance: open streams with it still count toward the cap of 2
  const s2 = await start({ OBS_MAX_STREAMS_PER_TOKEN: "2" });
  const ctls = [new AbortController(), new AbortController()];
  for (const c of ctls) { const r = await fetch(`${s2.base}/events/stream`, { headers: { authorization: `Bearer ${TOKEN}`, "last-event-id": "0" }, signal: c.signal }); expect(r.status).toBe(200); }
  expect(await s2.status("", { "last-event-id": "0" })).toBe(503);
  for (const c of ctls) c.abort();
}, 90000);

test("finding 7: OBS_STREAM_UNREAD_BYTES below the window budget is raised to it, so a healthy reader is not cut by a normal frame", async () => {
  const s = await start({ OBS_STREAM_UNREAD_BYTES: "1000", OBS_STREAM_QUEUE_BYTES: "20000" });
  const got = s.read("?session_id=s-f7", {}, (f) => evIds(f).length >= 1 || closed(f), 4000);
  await Bun.sleep(300);
  await s.post("s-f7", 1, { filler: WORDS(5000) });
  const fs = await got;
  expect(closed(fs)).toBe(false);
  expect(evIds(fs).length).toBe(1);
}, 30000);

test("M14: a reader on an IPv6 connection is credited from /proc/net/tcp6, so it is not cut at the unread cap while it reads everything", async () => {
  const s = await start({ OBS_HOST: "::1", OBS_STREAM_QUEUE_BYTES: "60000", OBS_STREAM_UNREAD_BYTES: "60000", OBS_STREAM_WINDOW_MS: "300", OBS_STREAM_SAMPLE_MS: "50" });
  const got = s.read("?session_id=s-m14", {}, (f) => evIds(f).length >= 10 || closed(f), 20000);
  await Bun.sleep(300);
  for (let i = 0; i < 10; i++) { await s.post("s-m14", 1, { filler: WORDS(20000) }); await Bun.sleep(400); } // 200 KB in all, over the 60 KB cap
  const fs = await got;
  expect(closed(fs), "not closed by the unread cap").toBe(false);
  expect(evIds(fs).length).toBe(10);
}, 60000);
