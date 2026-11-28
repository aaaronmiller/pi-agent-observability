// Review 4, finding 7: concurrent pi processes are separate producers; ended-or-running follows each producer's sequence and the
// event time, with a documented tie rule (a start first, an end last, then the producer name).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { byTime } from "../apps/observability/read-interface/answers";
import { createReadService } from "../apps/observability/read-interface/service";
import { ENVELOPE_VERSION } from "../shared/envelope";
import { PROCESS_PRODUCER } from "../extension/pi-observability";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const TOKEN = "process-order-token-1234567890";
const ev = (producer: string, epoch: number, seq: number, name: string, at: string, session = "s1") => ({
  envelope_version: ENVELOPE_VERSION, producer_id: producer, producer_epoch: epoch, seq, source: "pi", machine_id: "m",
  occurred_at: at, kind: "discovery", name, session_id: session, payload: {},
});
const store = () => { const d = mkdtempSync(join(tmpdir(), "obs-r4o-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
const count = async (s: ReturnType<typeof store>, nowIso: string) => {
  const svc = createReadService({ store: () => s, token: TOKEN, now: () => Date.parse(nowIso) });
  const a: any = await (await svc.handle(new Request("http://127.0.0.1/read/aggregate", { headers: { Host: "127.0.0.1", Authorization: `Bearer ${TOKEN}` } }))).json();
  return a.readings.find((r: any) => r.measure === "agent_count");
};

describe("each process is its own producer", () => {
  test("the producer name of this process is unique to it and a plain name the store accepts", () => {
    expect(PROCESS_PRODUCER).toMatch(/^pi-extension-[0-9a-f]{8}$/);
  });

  test("two processes running at once are ordered by time, not one whole process before the other", () => {
    // process A started first with the lower epoch; B started later. Their events interleave in real time.
    const a = (seq: number, name: string, at: string) => ev("pi-extension-aaaaaaaa", 100, seq, name, at);
    const b = (seq: number, name: string, at: string) => ev("pi-extension-bbbbbbbb", 200, seq, name, at, "s2");
    const merged = byTime([
      a(1, "x1", "2026-11-27T10:00:01.000Z"), a(2, "x3", "2026-11-27T10:00:03.000Z"), a(3, "x5", "2026-11-27T10:00:05.000Z"),
      b(1, "x2", "2026-11-27T10:00:02.000Z"), b(2, "x4", "2026-11-27T10:00:04.000Z"),
    ].map((e, i) => ({ ...e, received_at: "t", rebuilt: false, payload: {} })) as any);
    expect(merged.map((e) => e.name)).toEqual(["x1", "x2", "x3", "x4", "x5"]);
  });

  test("the old shared producer would have misordered them (epoch first): the premise of the finding", () => {
    const e = (epoch: number, seq: number, name: string, at: string) => ({ ...ev("pi-extension", epoch, seq, name, at), received_at: "t", rebuilt: false });
    const merged = byTime([e(100, 1, "x1", "2026-11-27T10:00:01.000Z"), e(100, 2, "x3", "2026-11-27T10:00:03.000Z"), e(200, 1, "x2", "2026-11-27T10:00:02.000Z")] as any);
    expect(merged.map((x) => x.name)).toEqual(["x1", "x3", "x2"]);   // one stream: whole epoch 100 first
  });
});

describe("ended or running", () => {
  test("a session resumed in a second process, its start later than the first process's end, is running", async () => {
    const s = store();
    ingestBatch(s, [
      ev("pi-extension-aaaaaaaa", 100, 1, "session.start", "2026-11-27T10:00:00.000Z"), ev("pi-extension-aaaaaaaa", 100, 2, "session.end", "2026-11-27T10:00:10.000Z"),
      ev("pi-extension-bbbbbbbb", 200, 1, "session.start", "2026-11-27T10:00:20.000Z"), ev("pi-extension-bbbbbbbb", 200, 2, "heartbeat", "2026-11-27T10:00:30.000Z"),
    ]);
    expect((await count(s, "2026-11-27T10:00:40.000Z")).value).toBe(1);
    s.close();
  });

  test("the same, with the rows arriving in the opposite order, gives the same answer", async () => {
    const s = store();
    ingestBatch(s, [
      ev("pi-extension-bbbbbbbb", 200, 2, "heartbeat", "2026-11-27T10:00:30.000Z"), ev("pi-extension-bbbbbbbb", 200, 1, "session.start", "2026-11-27T10:00:20.000Z"),
      ev("pi-extension-aaaaaaaa", 100, 2, "session.end", "2026-11-27T10:00:10.000Z"), ev("pi-extension-aaaaaaaa", 100, 1, "session.start", "2026-11-27T10:00:00.000Z"),
    ]);
    expect((await count(s, "2026-11-27T10:00:40.000Z")).value).toBe(1);
    s.close();
  });

  test("an end from the first process after the second process's start is the last word: not running", async () => {
    const s = store();
    ingestBatch(s, [
      ev("pi-extension-aaaaaaaa", 100, 1, "session.start", "2026-11-27T10:00:00.000Z"), ev("pi-extension-aaaaaaaa", 100, 2, "session.end", "2026-11-27T10:00:25.000Z"),
      ev("pi-extension-bbbbbbbb", 200, 1, "session.start", "2026-11-27T10:00:20.000Z"),
    ]);
    const r = await count(s, "2026-11-27T10:00:40.000Z");
    expect(r.state === "unavailable" || r.value === 0).toBe(true);
    s.close();
  });

  test("tie rule: a start and an end naming the same instant leave the session ended, whichever producer name is first", async () => {
    for (const [startProducer, endProducer] of [["pi-extension-aaaaaaaa", "pi-extension-bbbbbbbb"], ["pi-extension-bbbbbbbb", "pi-extension-aaaaaaaa"]]) {
      const s = store();
      ingestBatch(s, [ev(startProducer, 1, 1, "session.start", "2026-11-27T10:00:10.000Z"), ev(endProducer, 2, 1, "session.end", "2026-11-27T10:00:10.000Z")]);
      const r = await count(s, "2026-11-27T10:00:20.000Z");
      expect(r.state === "unavailable" || r.value === 0).toBe(true);
      s.close();
    }
  });
});
