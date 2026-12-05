// The shared fixture of the events, after and gaps questions (tests/fixtures/read-interface/events-after-gaps.json).
// This repository owns it. Here it is checked against the real read service; the views read the same file from here
// and check their adapter against it, so both sides of the edge are held to one record and no side tests a stand-in.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { createReadService } from "../apps/observability/read-interface/service";
import { contractStore } from "./fixtures/consumers/views/readers/events-adapter";

const fx = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/read-interface/events-after-gaps.json"), "utf8"));
const TOKEN = "fixture-token-1234567890";
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function realService() {
  const d = mkdtempSync(join(tmpdir(), "obs-shared-fx-")); roots.push(d);
  const store = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(store, fx.ingest, { now: () => fx.ingested_at });
  return createReadService({ store: () => store, token: TOKEN, now: () => Date.parse(fx.now) });
}
const offlineService = () => createReadService({ store: () => { throw new Error("store offline"); }, token: TOKEN, now: () => Date.parse(fx.now) });

type Svc = ReturnType<typeof createReadService>;
const answer = async (svc: Svc, path: string) => {
  const res = svc.handle(new Request(`http://127.0.0.1${path}`, { headers: { Authorization: `Bearer ${TOKEN}`, Host: "127.0.0.1" } }));
  return { status: res.status, body: await res.json() as any };
};
// The machine_id of the component's own record (producer_id events-intake) is derived from the host; the fixture holds machine-a.
const stable = (b: any) => (Array.isArray(b?.events) ? { ...b, events: b.events.map((e: any) => (e.producer_id === "events-intake" ? { ...e, machine_id: "machine-a" } : e)) } : b);
const asking = (svc: Svc) => async (question: string, args?: Record<string, unknown>) => {
  const qs = new URLSearchParams(Object.entries(args ?? {}).map(([k, v]) => [k, String(v)])).toString();
  const r = await answer(svc, `/read/${question}${qs ? `?${qs}` : ""}`);
  if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${JSON.stringify(r.body)}`);
  return stable(r.body);
};
const key = (e: any) => [e.producer, e.epoch, e.sequence, e.name];

test("the recorded answers are what the real read service answers, byte for byte", async () => {
  const svc = realService();
  for (const a of fx.answers) {
    const r = await answer(svc, a.path);
    expect(r.status, a.path).toBe(200);
    expect(stable(r.body), a.path).toEqual(a.body);
  }
});

test("the recorded unavailable answers are what the real service says when its store cannot be read", async () => {
  const svc = offlineService();
  for (const a of fx.unavailable) {
    const r = await answer(svc, a.path);
    expect(r.status, a.path).toBe(200);
    expect(r.body, a.path).toEqual(a.body);
  }
});

test("the views' adapter reads the real service's events, catch-up and gaps into the views' form, and the gap stays a gap", async () => {
  const store = contractStore(asking(realService()));
  expect(((await store.read("events")) as any[]).map(key)).toEqual(fx.views_form.events);
  expect(((await store.read("after", fx.views_form.after.cursor)) as any[]).map(key)).toEqual(fx.views_form.after.events);
  expect(await store.read("gaps")).toEqual(fx.views_form.gaps);
  // sequence 3 of producer-a epoch 1 is missing: it is reported as a gap and nothing stands in for it
  const events = (await store.read("events")) as any[];
  expect(events.filter((e) => e.producer === "producer-a" && e.epoch === 1).map((e) => e.sequence)).toEqual([1, 2, 4]);
});

test("the views' adapter reads an unavailable answer of the real service as unavailable with its reason, never as an empty list", async () => {
  const store = contractStore(asking(offlineService()));
  await expect(store.read("events")).rejects.toThrow(/unavailable.*store could not be read: store offline/);
  await expect(store.read("after", fx.views_form.after.cursor)).rejects.toThrow(/unavailable.*store offline/);
  await expect(store.read("gaps")).rejects.toThrow(/unavailable.*store offline/);
});

test("the views' adapter reads the real service's newest window as a window: the events in order, what was left out counted, and nothing left out when the window is the whole", async () => {
  const svc = realService();
  const { window: w, whole } = fx.views_form.newest;
  const cut = contractStore(async () => stable((await answer(svc, `/read/events?order=newest&limit=${w.limit}`)).body));
  expect(((await cut.read("events")) as any[]).map(key)).toEqual(w.events);
  expect(cut.window?.()).toEqual({ shown: w.events.length, older: w.older_events });
  const all = contractStore(async () => stable((await answer(svc, `/read/events?order=newest&limit=${whole.limit}`)).body));
  expect(((await all.read("events")) as any[]).map(key)).toEqual(whole.events);
  expect(all.window?.()).toBeNull();
});
