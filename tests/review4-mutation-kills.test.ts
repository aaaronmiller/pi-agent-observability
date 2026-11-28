// Review 4, finding 11: tests added for the single-line breaks of the last round's code that the earlier tests let through
// (each break was made in a temporary copy; the names M01 to M26 are in the held-list row H-52).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureBuffer } from "../adapters/shared/buffer";
import { redactText } from "../adapters/shared/redact";
import { ObsClient } from "../adapters/shared/obs-client";
import { ProducerState, SeqSource } from "../adapters/shared/producer-state";
import { byTime } from "../apps/observability/read-interface/answers";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-r4k-")); roots.push(d); return d; };
const loss = (l: any) => ({ producer_id: "p", producer_epoch: 1, seq: 9_000_000 + l.from_seq, session_id: l.session_id, name: "capture.loss", kind: "risk", payload: l });
const ev = (seq: number, session: string, pad = 200) => ({ producer_id: "p", producer_epoch: 1, seq, session_id: session, name: "heartbeat", payload: { pad: "x".repeat(pad) } });
const make = (d: string, limit: number) => new CaptureBuffer(join(d, "buf"), "p", { limitBytes: limit, machineId: "m", lossEvent: loss });
const lines = (b: CaptureBuffer) => readFileSync(b.path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

describe("append and upkeep", () => {
  test("M01: a record appended after a torn last record is kept whole (the torn tail is closed with a newline first)", () => {
    const d = dir();
    const b = make(d, 1_000_000);
    b.append(ev(1, "s"));
    appendFileSync(b.path, '{"producer_id":"p","producer_epoch":1,"seq":2,"payl'); // a crash mid-write: no newline
    b.append(ev(3, "s"));
    expect(b.peek(10).map((e) => e.seq)).toEqual([1, 3]);
  });

  test("M02: the newest record is never dropped, even when it alone is larger than the limit; nothing is counted lost", () => {
    const d = dir();
    const b = make(d, 1000);
    b.append(ev(1, "s", 3000));
    b.settle();
    expect(lines(b).map((l) => l.seq)).toEqual([1]);
    expect(b.losses).toEqual([]);
  });

  test("M03: two loss records of one session dropped together are carried with both counts", () => {
    const d = dir();
    const b = make(d, 6000);
    const carried = (from: number, to: number) => loss({ machine_id: "m", session_id: "s", from_seq: from, to_seq: to, count_dropped: to - from + 1, recorded_at: "2026-11-27T10:00:00.000Z" });
    const all: any[] = [carried(1000, 1004), carried(1010, 1013)]; // 5 and 4 captures lost earlier
    for (let i = 0; i < 80; i++) all.push(ev(i, "s"));
    writeFileSync(b.path, all.map((x) => JSON.stringify(x)).join("\n") + "\n", { mode: 0o600 });
    b.settle();
    const out = lines(b);
    const newLoss = out.filter((l) => l.name === "capture.loss");
    expect(newLoss.length).toBe(1);
    const plainKept = out.filter((l) => l.name !== "capture.loss").length;
    expect(newLoss[0].payload.count_dropped).toBe((80 - plainKept) + 5 + 4); // dropped now, plus both earlier losses, each with its own count
    expect(newLoss[0].payload.from_seq).toBe(0);
    expect(newLoss[0].payload.to_seq).toBe(1013);
  });

  test("M07: a small consumed prefix does not make the file be copied (the trim waits for 4 MB)", () => {
    const d = dir();
    const b = make(d, 50 * 1024 * 1024);
    for (let i = 0; i < 1000; i++) b.append(ev(i, "s"));
    b.ack(b.peek(600)); // the head moves over 600 of 1000: the prefix is larger than what remains, but small
    const before = statSync(b.path);
    b.settle();
    const after = statSync(b.path);
    expect(after.ino).toBe(before.ino);
    expect(after.size).toBe(before.size);
    expect(b.count()).toBe(400);
  });
});

describe("the hook's deadline", () => {
  test("M09: with a deadline already passed no request is made, and the buffer is untouched", async () => {
    const d = dir();
    const c = new ObsClient({ session_id: "s", cwd: "/w", pool: "claude-code", tags: [] }, "http://127.0.0.1:9", "t", new SeqSource("p-hook-k", new ProducerState(join(d, "state"))), join(d, "buf"));
    c.emit("custom", { custom_type: "x", data: 1 });
    const realFetch = globalThis.fetch; const realError = console.error;
    let fetched = 0; const said: string[] = [];
    (globalThis as any).fetch = (...a: any[]) => { fetched++; return realFetch(...(a as [any])); };
    console.error = (...a: any[]) => { said.push(a.join(" ")); };
    try { await c.drain(0); } finally { globalThis.fetch = realFetch; console.error = realError; }
    expect(fetched).toBe(0);
    expect(said.join("\n")).toContain("the deadline passed");
    expect(c.buffered()).toBe(1);
  });
});

describe("redaction", () => {
  test("M13: a run of 200 name characters is a blob and goes; 199 stay", () => {
    expect(redactText("a".repeat(200))).toBe("[redacted]");
    expect(redactText("a".repeat(199))).toBe("a".repeat(199));
    expect(redactText(`see ${"b".repeat(300)} here`)).toBe("see [redacted] here");
  });
});

describe("the tie rule between producers", () => {
  const e = (producer: string, seq: number, name: string, at: string) => ({ envelope_version: "1", producer_id: producer, producer_epoch: 1, seq, source: "pi", machine_id: "m", occurred_at: at, kind: "discovery", name, session_id: "s", payload: {}, received_at: "t", rebuilt: false });
  const T = "2026-11-27T10:00:00.000Z";
  test("M26: at one instant an end comes after another producer's event even when its producer name sorts first", () => {
    const merged = byTime([e("a-first", 1, "session.end", T), e("b-second", 1, "heartbeat", T)] as any);
    expect(merged.map((x) => x.name)).toEqual(["heartbeat", "session.end"]);
  });
  test("a start comes before another producer's event at one instant even when its producer name sorts last", () => {
    const merged = byTime([e("a-first", 1, "heartbeat", T), e("b-second", 1, "session.start", T)] as any);
    expect(merged.map((x) => x.name)).toEqual(["session.start", "heartbeat"]);
  });
});
