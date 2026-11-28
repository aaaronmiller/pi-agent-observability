// Independent check 8, finding 6: the id a stream frame carries is an explicit INTEGER PRIMARY KEY AUTOINCREMENT column of the event table,
// not the implicit rowid of a table with a text key (which VACUUM may renumber and which is reused when the newest rows are deleted).
// A store written by the older schema is migrated with its current ids kept.
import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, prepare } from "../apps/observability/db";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "obs-id-")); dirs.push(d); return d; };

const OLD_SCHEMA = `
CREATE TABLE sessions (session_id TEXT PRIMARY KEY, pool TEXT NOT NULL DEFAULT 'default', agent_name TEXT, cwd TEXT, session_file TEXT, provider TEXT, model TEXT, first_ts TEXT NOT NULL, last_ts TEXT NOT NULL, event_count INTEGER NOT NULL DEFAULT 0, tags_json TEXT NOT NULL DEFAULT '[]');
CREATE TABLE events (event_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts TEXT NOT NULL, type TEXT NOT NULL, pool TEXT NOT NULL DEFAULT 'default', tags_json TEXT NOT NULL DEFAULT '[]', payload_json TEXT NOT NULL, provider TEXT, model TEXT, FOREIGN KEY (session_id) REFERENCES sessions(session_id));
CREATE UNIQUE INDEX idx_events_session_seq ON events(session_id, seq);
CREATE INDEX idx_events_ts ON events(ts);
CREATE INDEX idx_events_pool ON events(pool);
CREATE INDEX idx_events_type ON events(type);`;

const ev = (n: number) => ({ $event_id: `e${n}`, $session_id: "s", $seq: n, $ts: "2026-11-28T10:00:00.000Z", $type: "custom", $pool: "default", $tags_json: "[]", $payload_json: "{}", $provider: null, $model: null });
const ids = (db: Database) => (db.query("SELECT id, event_id FROM events ORDER BY id").all() as any[]).map((r) => `${r.id}:${r.event_id}`);

test("a store of the older schema is migrated and keeps the ids it had, gaps included", () => {
  const path = join(tmp(), "obs.db");
  const old = new Database(path);
  old.run(OLD_SCHEMA);
  old.run("INSERT INTO sessions (session_id, first_ts, last_ts) VALUES ('s', 't', 't')");
  const ins = old.query("INSERT INTO events (event_id, session_id, seq, ts, type, payload_json) VALUES ($event_id, $session_id, $seq, $ts, $type, $payload_json)");
  for (let n = 1; n <= 4; n++) { const e: any = ev(n); ins.run({ $event_id: e.$event_id, $session_id: "s", $seq: n, $ts: e.$ts, $type: "custom", $payload_json: "{}" });}
  old.run("DELETE FROM events WHERE event_id = 'e3'");
  expect((old.query("SELECT rowid AS r FROM events ORDER BY rowid").all() as any[]).map((r) => r.r)).toEqual([1, 2, 4]);
  old.close();
  const db = createDb(path);
  expect(ids(db)).toEqual(["1:e1", "2:e2", "4:e4"]);
  // idempotent: opening again changes nothing, and the indexes are all there
  db.close();
  const again = createDb(path);
  expect(ids(again)).toEqual(["1:e1", "2:e2", "4:e4"]);
  const idx = (again.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events'").all() as any[]).map((r) => r.name);
  for (const n of ["idx_events_session_seq", "idx_events_ts", "idx_events_pool", "idx_events_type"]) expect(idx).toContain(n);
  // a duplicate event id is still ignored
  const q = prepare(again);
  expect(q.insertEvent.run(ev(1) as any).changes).toBe(0);
  expect(Number(q.insertEvent.run(ev(5) as any).lastInsertRowid), "the next id is past the largest migrated id (an ignored duplicate may use one up)").toBeGreaterThan(4);
});

test("an id is never reused: deleting the newest rows and vacuuming does not hand their ids to new events", () => {
  const db = createDb(join(tmp(), "obs.db"));
  const q = prepare(db);
  db.run("INSERT INTO sessions (session_id, first_ts, last_ts) VALUES ('s', 't', 't')");
  for (let n = 1; n <= 3; n++) q.insertEvent.run(ev(n) as any);
  db.run("DELETE FROM events WHERE event_id IN ('e2', 'e3')");
  db.run("VACUUM");
  const r = q.insertEvent.run(ev(4) as any);
  expect(Number(r.lastInsertRowid), "the new event gets an id past every id ever given").toBe(4);
  db.run("DELETE FROM events WHERE event_id = 'e4'");
  db.run("VACUUM");
  expect(Number(q.insertEvent.run(ev(5) as any).lastInsertRowid)).toBe(5);
  expect(ids(db)).toEqual(["1:e1", "5:e5"]);
});
