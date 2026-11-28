// Independent check 8, finding 3: a reconnect must not load every candidate row. The rows come from a lazy iterator and the replay stops
// pulling at the byte budget; a payload larger than the whole budget is not read out of the store at all.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createDb } from "../apps/observability/db";
import { replayRows, runReplay } from "../apps/observability/stream-replay";

test("the replay pulls rows lazily and stops pulling at the byte budget (no .all, no full load)", () => {
  let pulled = 0;
  function* gen() { for (let i = 1; i <= 5001; i++) { pulled++; yield { rid: i, payload_json: "x".repeat(1000) }; } }
  const fakeDb = { prepare: (_sql: string) => ({ iterate: (_p: unknown) => gen(), all: () => { throw new Error("loads every row"); }, finalize: () => {} }) } as unknown as Database;
  let window = 0; const frames: string[] = []; let closedWith = "";
  const rows = replayRows(fakeDb, { last: 0, limit: 5001, queueBytes: 20000 });
  runReplay({ rows, maxEvents: 5000, queueBytes: 20000, frameOf: (r) => `id: ${r.rid}\nevent: event\ndata: ${"y".repeat(1000)}\n\n`, windowBytes: () => window, push: (f) => { frames.push(f); window += f.length; return true; }, close: (r) => { closedWith = r; } });
  expect(closedWith).toContain("reconnect with the last id");
  expect(frames.length).toBeGreaterThan(10);
  expect(pulled, "rows pulled stay within one past the budget").toBeLessThanOrEqual(frames.length + 1);
});

function store() {
  const db = createDb(":memory:");
  const ins = db.query("INSERT INTO events (event_id, session_id, seq, ts, type, pool, tags_json, payload_json) VALUES ($e, 's', $n, 't', 'custom', 'default', '[]', $p)");
  db.query("INSERT INTO sessions (session_id, pool, first_ts, last_ts) VALUES ('s', 'default', 't', 't')").run();
  return { db, add: (n: number, payload: string) => ins.run({ $e: `e${n}`, $n: n, $p: payload } as any) };
}

test("a payload larger than the budget is not read out of the store: the row comes back without it", () => {
  const { db, add } = store();
  add(1, JSON.stringify({ a: 1 }));
  add(2, JSON.stringify({ big: "z".repeat(50000) }));
  add(3, JSON.stringify({ a: 3 }));
  const rows = [...replayRows(db, { last: 0, limit: 10, queueBytes: 20000 })] as any[];
  expect(rows.map((r) => r.event_id)).toEqual(["e1", "e2", "e3"]);
  expect(rows[1].payload_json, "the 50 KB payload is not loaded").toBeNull();
  expect(rows[0].payload_json).toBe('{"a":1}');
});

test("stopping early leaves the query usable: the next reconnect sees every row again", () => {
  const { db, add } = store();
  for (let i = 1; i <= 5; i++) add(i, "{}");
  for (const r of replayRows(db, { last: 0, limit: 10, queueBytes: 20000 })) { void r; break; }
  expect([...replayRows(db, { last: 0, limit: 10, queueBytes: 20000 })].length).toBe(5);
});

import { replaySql } from "../apps/observability/stream-replay";

test("finding 5: every filter shape of the replay query is answered from an index in id order, not by scanning the rest of the table", () => {
  const db = createDb(":memory:");
  const plan = (pool: boolean, session: boolean, tag: boolean) => (db.query("EXPLAIN QUERY PLAN " + replaySql(pool, session, tag)).all({ $last: 0, ...(pool ? { $pool: "p" } : {}), ...(session ? { $session: "s" } : {}), ...(tag ? { $tag: "t" } : {}), $limit: 10, $cap: 100 } as any) as any[]).map((r) => r.detail).join(" | ");
  expect(plan(false, false, false)).toMatch(/SEARCH events USING INTEGER PRIMARY KEY/);
  expect(plan(true, false, false)).toMatch(/USING (COVERING )?INDEX idx_events_pool/);
  expect(plan(false, true, false)).toMatch(/USING (COVERING )?INDEX idx_events_session_id/);
  expect(plan(true, true, false)).toMatch(/USING (COVERING )?INDEX idx_events_(pool|session_id)/);
  expect(plan(false, false, true)).toMatch(/SEARCH events USING INTEGER PRIMARY KEY/); // a tag has no index: it walks ids in order and stops at the limit
  for (const p of [plan(true, false, false), plan(false, true, false), plan(true, true, true)]) expect(p, "no sort step").not.toMatch(/TEMP B-TREE/);
});
