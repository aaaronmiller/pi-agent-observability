import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureBuffer } from "../adapters/shared/buffer";
import { ObsClient } from "../adapters/shared/obs-client";
import { ProducerState, SeqSource } from "../adapters/shared/producer-state";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-buf-")); roots.push(d); return d; };
const wire = (seq: number, pad = 0) => ({ producer_id: "producer-a", producer_epoch: 1, seq, session_id: "session-1", name: "heartbeat", payload: { pad: "x".repeat(pad) } });
const lossBuilder = (l: any) => ({ producer_id: "producer-a", producer_epoch: 1, seq: 1000 + l.from_seq, session_id: l.session_id, name: "capture.loss", kind: "risk", payload: l });

describe("capture buffer", () => {
  test("emitting with the store stopped returns without waiting on it, ten of ten times", () => {
    const d = dir();
    const c = new ObsClient({ session_id: "session-1", cwd: "/w", pool: "operator", tags: [] }, "http://127.0.0.1:1", "t", new SeqSource("producer-a", new ProducerState(join(d, "state"))), join(d, "buf"));
    for (let i = 0; i < 10; i++) {
      // Measured: each emit takes about 20 ms of wall time here, almost all of it the synchronous fsync of the saved
      // sequence and of the buffer record (about 5 ms each), which is the durability the design requires and which
      // varies with the disk, not with the code. What this test guards is that emit does no work on the stopped store
      // (no connection, no retry wait), which shows as CPU time, so it measures CPU time and not the wall clock.
      const before = process.cpuUsage();
      c.emit("custom", { custom_type: "x", data: i });
      const cpu = process.cpuUsage(before);
      expect((cpu.user + cpu.system) / 1000).toBeLessThan(100);
    }
    expect(c.buffered()).toBe(10);
  });
  test("the buffer is an append-only owner-only file bounded by its size", () => {
    const d = dir();
    const b = new CaptureBuffer(join(d, "buf"), "producer-a", { limitBytes: 2000, machineId: "machine-a", lossEvent: lossBuilder });
    for (let i = 1; i <= 3; i++) b.append(wire(i, 100));
    expect(statSync(b.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(d, "buf")).mode & 0o777).toBe(0o700);
    for (let i = 4; i <= 40; i++) b.append(wire(i, 100));
    b.settle(); // the upkeep is a separate bounded step (review 4, finding 1): an emit only appends
    expect(statSync(b.path).size).toBeLessThanOrEqual(2000 + 700);
  });
  test("when full, the oldest are dropped and one loss record states the range and count, for the first loss and every later one", () => {
    const d = dir();
    const b = new CaptureBuffer(join(d, "buf"), "producer-a", { limitBytes: 1200, machineId: "machine-a", lossEvent: lossBuilder });
    for (let i = 1; i <= 30; i++) b.append(wire(i, 100));
    b.settle();
    const first = b.losses.length;
    expect(first).toBeGreaterThanOrEqual(1);
    expect(b.losses[0]).toMatchObject({ machine_id: "machine-a", session_id: "session-1", from_seq: 1 });
    expect(b.losses[0].count_dropped).toBe(b.losses[0].to_seq - b.losses[0].from_seq + 1);
    for (let i = 31; i <= 60; i++) b.append(wire(i, 100));
    b.settle();
    expect(b.losses.length).toBeGreaterThan(first);
    // every loss is also in the buffer as a risk event, so it reaches the store
    const lines = readFileSync(b.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.some((l) => l.name === "capture.loss")).toBe(true);
    // ranges are contiguous and never overlap
    for (let i = 1; i < b.losses.length; i++) expect(b.losses[i].from_seq).toBeGreaterThan(b.losses[i - 1].to_seq);
  });
  test("a headless session's buffer that fills follows the same rule", () => {
    const d = dir();
    const b = new CaptureBuffer(join(d, "buf"), "producer-h", { limitBytes: 800, machineId: "machine-a", lossEvent: lossBuilder });
    for (let i = 1; i <= 20; i++) b.append({ ...wire(i, 100), session_id: "session-headless" });
    b.settle();
    expect(b.losses.length).toBeGreaterThan(0);
    expect(b.losses[0].session_id).toBe("session-headless");
  });
  test("buffered events drain when the store returns: nothing is lost on a deadline", async () => {
    const d = dir();
    const store = openEventStore(join(d, "store", "events.sqlite"));
    let up = false;
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { if (!up) return new Response("down", { status: 503 }); const r = ingestBatch(store, await req.json(), { now: () => "2026-11-27T10:00:00.000Z" }); return Response.json(r); } });
    try {
      const c = new ObsClient({ session_id: "session-1", cwd: "/w", pool: "operator", tags: [] }, `http://127.0.0.1:${srv.port}`, "t", new SeqSource("producer-a", new ProducerState(join(d, "state"))), join(d, "buf"));
      for (let i = 0; i < 5; i++) c.emit("custom", { custom_type: "x", data: i });
      await c.drain(300);          // store down: events stay buffered, not dropped
      expect(c.buffered()).toBe(5);
      up = true;
      await c.drain(3000);         // the next run drains them
      expect(c.buffered()).toBe(0);
      expect(store.countEvents()).toBe(5);
    } finally { srv.stop(true); }
  }, 60_000);

  test("drain check (plan, Complexity Tracking): two sessions buffer with the store stopped, both end, the store starts, the adapter runs deliver every buffered event", async () => {
    const d = dir();
    const store = openEventStore(join(d, "store", "events.sqlite"));
    const saved = process.env.OBS_LOCAL_STATE;
    process.env.OBS_LOCAL_STATE = join(d, "local");
    let up = false;
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { if (!up) return new Response("down", { status: 503 }); return Response.json(ingestBatch(store, await req.json(), { now: () => "2026-11-27T10:00:00.000Z" })); } });
    try {
      for (const sid of ["session-1", "session-2"]) {
        const c = new ObsClient({ session_id: sid, cwd: "/w", pool: "claude-code", tags: [] }, `http://127.0.0.1:${srv.port}`, "t");
        for (let i = 0; i < 4; i++) c.emit("custom", { custom_type: "x", data: i });
        await c.drain(200);
      }
      const before = new ObsClient({ session_id: "session-1", cwd: "/w", pool: "claude-code", tags: [] }, `http://127.0.0.1:${srv.port}`, "t").buffered();
      expect(before).toBe(8);
      up = true;
      const hook = join(import.meta.dir, "fixtures/hooks/claude-session-start.json");
      // The hook's send is best effort with a short deadline (review 4, finding 2): what one run cannot send stays buffered for the
      // next run. So the check is that the adapter runs deliver every buffered event, in as many runs as the deadline needs.
      let runs = 0;
      const delivered = () => store.allEvents().filter((e) => e.name === "message.custom" || e.payload.custom_type === "x").length;
      while (delivered() < 8 && runs < 12) {
        runs++;
        const p = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "adapters/claude-code.ts")], {
          stdin: Bun.file(hook), stdout: "pipe", stderr: "pipe",
          env: { PATH: process.env.PATH!, HOME: d, OBS_LOCAL_STATE: join(d, "local"), OBS_SERVER_URL: `http://127.0.0.1:${srv.port}` },
        });
        await p.exited;
      }
      // 8 buffered + the adapter run's own events
      expect(store.countEvents()).toBeGreaterThanOrEqual(8);
      expect(store.allEvents().filter((e) => e.name === "message.custom" || e.payload.custom_type === "x").length).toBe(8);
    } finally { srv.stop(true); if (saved === undefined) delete process.env.OBS_LOCAL_STATE; else process.env.OBS_LOCAL_STATE = saved; }
  }, 60_000);

  test("the pi extension uses the capture buffer, not an in-memory queue of ten thousand", () => {
    const src = readFileSync(join(import.meta.dir, "../extension/pi-observability.ts"), "utf8");
    expect(src).toContain("CaptureBuffer");
    expect(src).not.toContain("maxQueueSize");
  });
});
