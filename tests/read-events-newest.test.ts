// The `order=newest` option of the events question: the newest N events, still answered in chronological order, with a
// field that says whether older events exist beyond the window. Without the option the answer is what it always was.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore, type EventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { createReadService } from "../apps/observability/read-interface/service";
import { byTime } from "../apps/observability/read-interface/answers";
import { runReadCommand } from "../apps/observability/read-interface/command";
import { ENVELOPE_VERSION } from "../shared/envelope";

const secrets = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/secrets.json"), "utf8"));
const NOW = Date.parse("2026-12-04T10:10:00.000Z");
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const storePath = () => { const d = mkdtempSync(join(tmpdir(), "obs-newest-")); roots.push(d); return join(d, "state", "events.sqlite"); };
const fresh = () => openEventStore(storePath());

const ev = (o: Record<string, unknown>) => ({
  envelope_version: ENVELOPE_VERSION, producer_id: "p1", producer_epoch: 1, seq: 1, source: "harness-a", machine_id: "machine-a",
  occurred_at: "2026-12-04T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: {}, ...o,
});
const at = (s: number) => new Date(Date.parse("2026-12-04T10:00:00.000Z") + s * 1000).toISOString();
const svc = (store: () => EventStore) => createReadService({ store, token: secrets.token, now: () => NOW });
const get = (s: ReturnType<typeof svc>, path: string) => s.handle(new Request(`http://127.0.0.1:43190${path}`, { headers: { Authorization: `Bearer ${secrets.token}`, Host: "127.0.0.1:43190" } }));
const keys = (b: any) => b.events.map((e: any) => `${e.producer_id}:${e.producer_epoch}:${e.seq}`);

/** Three producers writing on their own clocks, 30 events, seeded into one store. */
function seeded(n = 30) {
  const s = fresh();
  const batch: any[] = [];
  for (let i = 0; i < n; i++) {
    const p = ["pa", "pb", "pc"][i % 3];
    batch.push(ev({ producer_id: p, seq: Math.floor(i / 3) + 1, occurred_at: at(i), kind: i % 4 === 0 ? "gate" : "discovery", session_id: i % 2 ? "s1" : "s2" }));
  }
  ingestBatch(s, batch, { now: () => at(n + 1) });
  return s;
}

describe("/read/events?order=newest", () => {
  test("without the option the answer is as it always was: no new field, and order=oldest is the same answer byte for byte", async () => {
    const s = seeded();
    const service = svc(() => s);
    const plain = await (await get(service, "/read/events?limit=5")).text();
    expect(Object.keys(JSON.parse(plain)).sort()).toEqual(["answered_at", "events", "interface_version", "question"]);
    expect(await (await get(service, "/read/events?limit=5&order=oldest")).text()).toBe(plain);
    expect(await (await get(service, "/read/events?order=oldest")).text()).toBe(await (await get(service, "/read/events")).text());
  });

  test("the newest N come back in chronological order and equal the tail of the whole list; the answer says older events exist and how many", async () => {
    const s = seeded();
    const service = svc(() => s);
    const all: any = await (await get(service, "/read/events")).json();
    const w: any = await (await get(service, "/read/events?order=newest&limit=7")).json();
    expect(keys(w)).toEqual(keys(all).slice(-7));
    expect(w.truncated).toBe(true);
    expect(w.older_events).toBe(23);
    expect(w).toMatchObject({ interface_version: "1", question: "events" });
    // the cut and the whole: at the size of the store, nothing is older
    for (const lim of [30, 31, 1000]) {
      const full: any = await (await get(service, `/read/events?order=newest&limit=${lim}`)).json();
      expect(keys(full)).toEqual(keys(all));
      expect(full.truncated).toBe(false);
      expect(full.older_events).toBe(0);
    }
    const one: any = await (await get(service, "/read/events?order=newest&limit=1")).json();
    expect(keys(one)).toEqual(keys(all).slice(-1));
    expect(one.older_events).toBe(29);
  });

  test("without a limit order=newest answers every event, not truncated", async () => {
    const s = seeded();
    const service = svc(() => s);
    const all: any = await (await get(service, "/read/events")).json();
    const n: any = await (await get(service, "/read/events?order=newest")).json();
    expect(keys(n)).toEqual(keys(all));
    expect(n.truncated).toBe(false);
    expect(n.older_events).toBe(0);
  });

  test("the filters apply before the window, and the older count is of the matching events only", async () => {
    const s = seeded();
    const service = svc(() => s);
    const allPb: any = await (await get(service, "/read/events?producer_id=pb")).json();
    const pb: any = await (await get(service, "/read/events?producer_id=pb&order=newest&limit=4")).json();
    expect(keys(pb)).toEqual(keys(allPb).slice(-4));
    expect(pb.older_events).toBe(allPb.events.length - 4);
    const allGate: any = await (await get(service, "/read/events?kind=gate&session=s2")).json();
    const gate: any = await (await get(service, "/read/events?kind=gate&session=s2&order=newest&limit=2")).json();
    expect(keys(gate)).toEqual(keys(allGate).slice(-2));
    expect(gate.older_events).toBe(allGate.events.length - 2);
    const none: any = await (await get(service, "/read/events?producer_id=nobody&order=newest&limit=3")).json();
    expect(none).toMatchObject({ events: [], truncated: false, older_events: 0 });
  });

  test("newest means the latest instant, not the latest text: an offset time is read as the instant it names", async () => {
    const s = fresh();
    ingestBatch(s, [
      ev({ producer_id: "pa", seq: 1, occurred_at: "2026-12-04T12:00:00+02:00" }), // 10:00Z, but the later text
      ev({ producer_id: "pb", seq: 1, occurred_at: "2026-12-04T11:00:00.000Z" }),
      ev({ producer_id: "pc", seq: 1, occurred_at: "2026-12-04T11:30:00.250+00:00" }),
    ], { now: () => "2026-12-04T12:00:00.000Z" });
    const w: any = await (await get(svc(() => s), "/read/events?order=newest&limit=2")).json();
    expect(keys(w)).toEqual(["pb:1:1", "pc:1:1"]);
    expect(w.older_events).toBe(1);
  });

  test("a producer's events keep their sequence order inside the window", async () => {
    const s = fresh();
    ingestBatch(s, [
      ev({ producer_id: "pa", seq: 1, occurred_at: at(1) }),
      ev({ producer_id: "pa", seq: 2, occurred_at: at(2) }),
      ev({ producer_id: "pa", seq: 3, occurred_at: at(3) }),
      ev({ producer_id: "pb", seq: 1, occurred_at: at(2) }),
    ], { now: () => at(9) });
    const w: any = await (await get(svc(() => s), "/read/events?order=newest&limit=3")).json();
    const pa = keys(w).filter((k: string) => k.startsWith("pa"));
    expect(pa).toEqual([...pa].sort());
    expect(w.events.length).toBe(3);
  });

  test("a malformed order, or a bad limit with it, is refused with 400 and no echo of the value", async () => {
    const s = seeded();
    const service = svc(() => s);
    for (const bad of ["", "latest", "NEWEST", "newest,oldest", "new", "1", "oldest%20"]) {
      const r = await get(service, `/read/events?order=${bad}`);
      expect(r.status, bad).toBe(400);
      const text = await r.text();
      expect(JSON.parse(text).error).toBe("order must be oldest or newest");
    }
    const weird = await get(service, "/read/events?order=%3Cscript%3E");
    expect(weird.status).toBe(400);
    expect(await weird.text()).not.toContain("script");
    for (const bad of ["0", "-1", "abc", "1.5", ""]) expect((await get(service, `/read/events?order=newest&limit=${encodeURIComponent(bad)}`)).status, bad).toBe(400);
    // the option belongs to events alone: the other questions ignore it as they ignore any unknown parameter
    expect((await get(service, "/read/gaps?order=bogus")).status).toBe(200);
  });

  test("the newest window is read by a store query, not by loading every event: allEvents is never called, and the store query is bounded", async () => {
    const real = seeded();
    const guarded: EventStore = { ...real, allEvents: () => { throw new Error("allEvents must not be called for order=newest"); } };
    const w: any = await (await get(svc(() => guarded), "/read/events?order=newest&limit=5")).json();
    expect(w.state).toBeUndefined();
    expect(w.events.length).toBe(5);
    expect(w.older_events).toBe(25);
    // the window the store returns holds the limit and not a row more
    const win = real.latestEvents({ limit: 4 });
    expect(win.events.length).toBe(4);
    expect(win.older).toBe(26);
    expect(real.latestEvents({ limit: 100 })).toMatchObject({ older: 0 });
    expect(real.latestEvents({}).events.length).toBe(30);
    // the old path is untouched: allEvents callers still see every event
    expect(real.allEvents().length).toBe(30);
  });

  test("the window is the tail of the whole chronological list on a larger store of five producers", async () => {
    const s = fresh();
    const batch: any[] = [];
    for (let i = 0; i < 600; i++) batch.push(ev({ producer_id: `p${i % 5}`, seq: Math.floor(i / 5) + 1, occurred_at: at(i), kind: i % 7 === 0 ? "gate" : "discovery" }));
    for (let i = 0; i < batch.length; i += 500) ingestBatch(s, batch.slice(i, i + 500), { now: () => at(3000) });
    const service = svc(() => s);
    const all: any = await (await get(service, "/read/events")).json();
    for (const lim of [1, 10, 333, 599]) {
      const w: any = await (await get(service, `/read/events?order=newest&limit=${lim}`)).json();
      expect(keys(w), String(lim)).toEqual(keys(all).slice(-lim));
      expect(w.older_events).toBe(600 - lim);
    }
    expect(byTime(s.allEvents()).length).toBe(600);
  });

  test("an unreadable store answers unavailable with its reason, never an empty window", async () => {
    const service = svc(() => { throw new Error("store offline"); });
    const w: any = await (await get(service, "/read/events?order=newest&limit=3")).json();
    expect(w).toMatchObject({ state: "unavailable", reason: "store could not be read: store offline" });
    expect(w.events).toBeUndefined();
  });

  test("the command takes --order and answers what the service answers", async () => {
    const path = storePath();
    const s = openEventStore(path);
    ingestBatch(s, Array.from({ length: 6 }, (_, i) => ev({ producer_id: "p1", seq: i + 1, occurred_at: at(i) })), { now: () => at(9) });
    const service = svc(() => s);
    try {
      const cli = await runReadCommand(["events", "--order", "newest", "--limit", "2", "--store", path], { now: () => NOW, env: {} });
      expect(cli.code).toBe(0);
      expect(JSON.parse(cli.stdout)).toEqual(await (await get(service, "/read/events?order=newest&limit=2")).json());
      expect(JSON.parse(cli.stdout).older_events).toBe(4);
      const bad = await runReadCommand(["events", "--order", "latest", "--store", path], { now: () => NOW, env: {} });
      expect(bad.code).toBe(2);
    } finally { s.close(); }
  });
});
