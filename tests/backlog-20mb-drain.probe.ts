// STATE 2026-12-17 01:06 PST: this is a probe, not yet a suite test (the file name keeps it out of `bun test`; run it with
// `bun test ./tests/backlog-20mb-drain.probe.ts`). Two runs on a loaded machine: 30,001 events (21.3 MB) drained in 133.9 s and in
// 32.0 s, every event stored exactly once and none missing. The check that `received_at` never goes back along the buffer order
// failed in both, and the second run showed why: seq 12062 was stamped 2.071 s before seq 12061 inside one batch, which is one loop
// in one transaction, so the store's wall clock had stepped back (the system journal of that machine recorded "Time jumped
// backwards" 50 times that night, three of them during the first run). No arrival was out of order. A step back inside a batch is
// now reported and not failed. One at the first event of a batch still fails, because there the clock and a real reorder look the
// same: the events table keeps no arrival order besides `received_at`. Give the store one, or a stamp that never goes back, before
// renaming this to .test.ts.
// A 20 MB backlog after a long outage (2026-12-16). The laptop's capture buffer had grown to 21 MB while its store was away; this
// proves such a backlog drains whole, in order, with nothing lost and nothing stored twice, through an outage, a drainer killed
// mid-way and a restart. The store is a throwaway: the real server on another port, a temporary token, a temporary data folder.
//
// What the test found when first written: the store committed every statement on its own (about 50 events a second, so over ten
// minutes for this backlog). The intake now takes a batch in one transaction (apps/observability/intake.ts).
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureBuffer } from "../adapters/shared/buffer";
import { drainerGone, startStore, until } from "./harness";

const TARGET_BYTES = 20 * 1024 * 1024;
const dir = mkdtempSync(join(tmpdir(), "obs-backlog-"));
const drain = join(import.meta.dir, "..", "adapters/drain.ts");
let store: Awaited<ReturnType<typeof startStore>> | null = null;
afterAll(async () => { await store?.stop(); rmSync(dir, { recursive: true, force: true }); });

/** One event as a hook leaves it in the buffer: a new epoch for every hook process, the sequence rising through them all. */
const eventAt = (i: number) => ({
  locator: `claude-code:sess-${Math.floor(i / 400)}#${i}`, envelope_version: "1", producer_id: "claude-code", producer_epoch: 7_000_000_000_000 + Math.floor(i / 3),
  seq: i, source: "claude-code", machine_id: "machine-test", harness: "claude-code", session_id: `sess-${Math.floor(i / 400)}`,
  occurred_at: new Date(Date.parse("2026-11-30T22:14:34.000Z") + i * 40_000).toISOString(), kind: "discovery", name: i % 2 ? "tool.end" : "tool.start",
  payload: { n: i, tool_call_id: `toolu_${i}`, tool_name: "Bash", payload_captured: false, pad: "x".repeat(330) },
});

const runDrainer = (env: Record<string, string>) => Bun.spawn(["bun", "run", drain], { stdout: "ignore", stderr: "ignore", env });

test("a 20 MB backlog drains in order after an outage, a killed drainer and a restart, with no loss and no duplicate", async () => {
  store = await startStore(dir, { OBS_DRAIN_LINGER_MS: "500", OBS_DRAIN_COOLDOWN_MS: "200" });
  const bufDir = join(dir, "state", "local", "capture-buffer");
  const buf = new CaptureBuffer(bufDir, "claude-code", { limitBytes: 50 * 1024 * 1024, machineId: "machine-test", lossEvent: (l) => ({ ...l }) });

  // The outage: the store is away while the backlog builds up.
  await store.stop();
  buf.append(eventAt(0)); // made by the buffer itself, so the folder and the file are the owner-only ones the adapters use
  let total = 1;
  for (let bytes = statSync(buf.path).size; bytes < TARGET_BYTES;) {
    let chunk = "";
    for (let k = 0; k < 2000; k++) chunk += JSON.stringify(eventAt(total++)) + "\n";
    appendFileSync(buf.path, chunk);
    bytes += Buffer.byteLength(chunk);
  }
  const size = statSync(buf.path).size;
  expect(size).toBeGreaterThanOrEqual(TARGET_BYTES);
  expect(buf.count()).toBe(total);

  // A drainer started during the outage gives up, takes nothing out and leaves no head record.
  expect(await runDrainer(store.env).exited).toBe(0);
  expect(statSync(buf.path).size).toBe(size);
  expect(existsSync(`${buf.path}.head`)).toBe(false);
  expect(buf.count()).toBe(total);

  // The store is back. The first drainer is killed part of the way through, as a crash or a reboot would.
  await store.restart();
  await Bun.sleep(250); // past the short cool-down the failed drain left
  const t0 = Date.now();
  const first = runDrainer(store.env);
  await until(async () => (await store!.total()) >= 5000, 240_000);
  first.kill(9);
  await first.exited;
  const midway = await store.total();
  expect(midway).toBeLessThan(total);

  // The next drainer takes over from the head record and finishes; what the killed one had sent but not yet marked is sent again
  // and the store ignores the repeat.
  expect(await runDrainer(store.env).exited).toBe(0);
  await drainerGone(dir);
  const seconds = (Date.now() - t0) / 1000;
  console.log(`[backlog] ${total} events, ${(size / 1024 / 1024).toFixed(1)} MB drained in ${seconds.toFixed(1)} s (${Math.round(total / seconds)} events a second), ${midway} before the kill`);

  expect(buf.count()).toBe(0);
  expect(statSync(buf.path).size).toBe(0);

  // Read the store's own file: every event once, none missing, and received in the order the buffer held them.
  await store.stop();
  const db = new Database(store.env.OBS_EVENT_STORE, { readonly: true });
  try {
    const rows = db.query("SELECT seq, received_at, payload_json FROM events WHERE producer_id = 'claude-code' ORDER BY seq").all() as { seq: number; received_at: string; payload_json: string }[];
    expect(rows.length).toBe(total); // the key (producer, epoch, sequence) admits no duplicate, so an equal count is no loss and no repeat
    // `received_at` is the store's wall clock at intake, taken once per event in batch order (intake.ts), and the events table keeps
    // no other record of arrival order. The drainers here send 50 at a time from the head, so a batch starts at a multiple of 50 and
    // is one loop in one transaction: a step back inside a batch can only be the clock going back, and it is reported, not failed.
    // A step back at the first event of a batch could also be a real reorder, so it fails.
    let complete = true, last = "";
    const clockWentBack: string[] = [], mayBeReorder: string[] = [];
    rows.forEach((r, i) => {
      if (r.seq !== i || JSON.parse(r.payload_json).n !== i) complete = false;
      if (r.received_at < last) (r.seq % 50 ? clockWentBack : mayBeReorder).push(`seq ${r.seq} at ${r.received_at} after ${last}`);
      last = r.received_at;
    });
    expect(complete).toBe(true);
    if (clockWentBack.length) console.log(`[backlog] the store's clock went back inside a batch ${clockWentBack.length} time(s): ${clockWentBack.slice(0, 5).join("; ")}`);
    expect(mayBeReorder).toEqual([]);
    // An event that arrived before an earlier one of its producer would have left a gap or disorder record, and a refused one a refusal.
    const count = (sql: string) => (db.query(sql).get() as { n: number }).n;
    expect(count("SELECT COUNT(*) AS n FROM gaps")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM refusals")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM events WHERE name IN ('gap.found', 'event.refused', 'capture.loss')")).toBe(0);
  } finally { db.close(); }
}, 600_000);
