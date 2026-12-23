/**
 * db.ts — SQLite schema + prepared queries for Pi Observability server.
 *
 * Schema matches SPEC.md §Storage exactly, plus the (session_id, seq) UNIQUE
 * constraint required by the wire contract.
 */

import { assertInsideGuard } from "./test-guard.js";
import { Database } from "bun:sqlite";
import { chmodSync, lstatSync } from "node:fs";
import { dirname } from "node:path";
import { ensureOwnerDir, tightenOwnerDir } from "../../adapters/shared/safe-fs.js";
import type { EnvelopeEvent, RefusalReason } from "../../shared/envelope.js";
import type { ObsEvent, SessionSummary, HealthResponse } from "../../shared/types.js";

// ─── Schema ─────────────────────────────────────────────────────────────────

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id   TEXT PRIMARY KEY,
  pool         TEXT NOT NULL DEFAULT 'default',
  agent_name   TEXT,
  cwd          TEXT,
  session_file TEXT,
  provider     TEXT,
  model        TEXT,
  first_ts     TEXT NOT NULL,
  last_ts      TEXT NOT NULL,
  event_count  INTEGER NOT NULL DEFAULT 0,
  tags_json    TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id     TEXT NOT NULL UNIQUE,
  session_id   TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  ts           TEXT NOT NULL,
  type         TEXT NOT NULL,
  pool         TEXT NOT NULL DEFAULT 'default',
  tags_json    TEXT NOT NULL DEFAULT '[]',
  payload_json TEXT NOT NULL,
  provider     TEXT,
  model        TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(session_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_pool ON events(pool);
CREATE INDEX IF NOT EXISTS idx_events_session_id ON events(session_id, id);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);
`;

// ─── Types ──────────────────────────────────────────────────────────────────

export interface PreparedQueries {
  insertEvent: ReturnType<Database["query"]>;
  upsertSession: ReturnType<Database["query"]>;
  upsertSessionNoBump: ReturnType<Database["query"]>;
  listSessions: ReturnType<Database["query"]>;
  getSessionEvents: ReturnType<Database["query"]>;
  getSessionEventsSince: ReturnType<Database["query"]>;
  getSessionStats: ReturnType<Database["query"]>;
  getSession: ReturnType<Database["query"]>;
  countTotals: ReturnType<Database["query"]>;
  searchSessions: ReturnType<Database["query"]>;
  distinctModels: ReturnType<Database["query"]>;
  distinctProviders: ReturnType<Database["query"]>;
}

// ─── Init ───────────────────────────────────────────────────────────────────

export function createDb(path: string): Database {
  assertInsideGuard(path);
  const real = path !== ":memory:" && path !== "";
  if (real) tightenOwnerDir(dirname(path)); // the legacy store lives in an owner-only folder
  const db = new Database(path);
  if (real) chmodSync(path, 0o600); // and is itself owner-only; the journal files take the same mode
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 5000");
  migrateEventIds(db);
  db.run(SCHEMA);
  return db;
}

/**
 * The id a stream frame carries is the `id` column of the event table, an INTEGER PRIMARY KEY AUTOINCREMENT: it only grows and is never
 * handed out twice, and VACUUM leaves it alone. The older table had a text key, so its ids were the implicit rowid, which VACUUM may
 * renumber and which is reused when the newest rows are deleted. A store of that kind is rebuilt in one transaction with every event
 * keeping the rowid it had as its id (the sequence then starts past the largest), so a client's Last-Event-ID stays valid.
 */
function migrateEventIds(db: Database): void {
  const cols = db.query("PRAGMA table_info(events)").all() as Array<{ name: string }>;
  if (cols.length === 0 || cols.some((c) => c.name === "id")) return;
  db.run("BEGIN IMMEDIATE");
  try {
    db.run("ALTER TABLE events RENAME TO events_old");
    db.run("DROP INDEX IF EXISTS idx_events_session_seq");
    for (const i of ["idx_events_ts", "idx_events_pool", "idx_events_type"]) db.run(`DROP INDEX IF EXISTS ${i}`);
    db.run(SCHEMA); // creates the new events table and every index (the other tables already exist)
    db.run(`INSERT INTO events (id, event_id, session_id, seq, ts, type, pool, tags_json, payload_json, provider, model)
            SELECT rowid, event_id, session_id, seq, ts, type, pool, tags_json, payload_json, provider, model FROM events_old ORDER BY rowid`);
    db.run("DROP TABLE events_old");
    db.run("COMMIT");
  } catch (e) {
    try { db.run("ROLLBACK"); } catch { /* nothing open */ }
    throw e;
  }
}

export function prepare(db: Database): PreparedQueries {
  // ── Insert event (idempotent) ───────────────────────────────────────────
  const insertEvent = db.query(`
    INSERT OR IGNORE INTO events
      (event_id, session_id, seq, ts, type, pool, tags_json, payload_json, provider, model)
    VALUES
      ($event_id, $session_id, $seq, $ts, $type, $pool, $tags_json, $payload_json, $provider, $model)
  `);

  // ── Upsert session (bumps event_count) ──────────────────────────────────
  //
  // COALESCE logic: don't overwrite non-null existing fields with null
  // incoming values. Tags are merged via UNION to accumulate unique tags.
  const upsertSession = db.query(`
    INSERT INTO sessions
      (session_id, pool, agent_name, cwd, session_file, provider, model, first_ts, last_ts, event_count, tags_json)
    VALUES
      ($session_id, $pool, $agent_name, $cwd, $session_file, $provider, $model, $ts, $ts, 1, $tags_json)
    ON CONFLICT(session_id) DO UPDATE SET
      pool         = COALESCE(excluded.pool,         sessions.pool),
      agent_name   = COALESCE(excluded.agent_name,   sessions.agent_name),
      cwd          = COALESCE(excluded.cwd,          sessions.cwd),
      session_file = COALESCE(excluded.session_file, sessions.session_file),
      provider     = COALESCE(excluded.provider,     sessions.provider),
      model        = COALESCE(excluded.model,        sessions.model),
      first_ts     = COALESCE(sessions.first_ts,     excluded.last_ts),
      last_ts      = MAX(excluded.last_ts,           sessions.last_ts),
      event_count  = sessions.event_count + 1,
      tags_json    = (
        SELECT json_group_array(DISTINCT value)
        FROM (
          SELECT value FROM json_each(sessions.tags_json)
          UNION
          SELECT value FROM json_each(excluded.tags_json)
        )
      )
  `);

  // ── Upsert session without bumping event_count (duplicate events) ──────
  const upsertSessionNoBump = db.query(`
    INSERT INTO sessions
      (session_id, pool, agent_name, cwd, session_file, provider, model, first_ts, last_ts, event_count, tags_json)
    VALUES
      ($session_id, $pool, $agent_name, $cwd, $session_file, $provider, $model, $ts, $ts, 1, $tags_json)
    ON CONFLICT(session_id) DO UPDATE SET
      pool         = COALESCE(excluded.pool,         sessions.pool),
      agent_name   = COALESCE(excluded.agent_name,   sessions.agent_name),
      cwd          = COALESCE(excluded.cwd,          sessions.cwd),
      session_file = COALESCE(excluded.session_file, sessions.session_file),
      provider     = COALESCE(excluded.provider,     sessions.provider),
      model        = COALESCE(excluded.model,        sessions.model),
      first_ts     = COALESCE(sessions.first_ts,     excluded.last_ts),
      last_ts      = MAX(excluded.last_ts,           sessions.last_ts),
      tags_json    = (
        SELECT json_group_array(DISTINCT value)
        FROM (
          SELECT value FROM json_each(sessions.tags_json)
          UNION
          SELECT value FROM json_each(excluded.tags_json)
        )
      )
  `);

  // ── List sessions (with optional pool/tag/since/limit filters) ──────────
  const listSessions = db.query(`
    SELECT
      session_id, pool,
      COALESCE(agent_name, '') AS agent_name,
      COALESCE(cwd, '') AS cwd,
      COALESCE(session_file, '') AS session_file,
      COALESCE(provider, '') AS provider,
      COALESCE(model, '') AS model,
      first_ts, last_ts, event_count,
      tags_json
    FROM sessions
    WHERE ($pool = '' OR pool = $pool)
      AND ($tag = '' OR EXISTS (
        SELECT 1 FROM json_each(tags_json) WHERE value = $tag
      ))
    ORDER BY last_ts DESC
    LIMIT $limit
    OFFSET $offset
  `);

  // ── Get events for a session (backward pagination) ─────────────────────
  // before_seq: return events with seq < before_seq ordered DESC.
  // When before_seq IS NULL, return latest events up to $limit.
  const getSessionEvents = db.query(`
    SELECT
      event_id, session_id, seq, ts, type, pool, tags_json, payload_json, provider, model
    FROM events
    WHERE session_id = $session_id
      AND ($type = '' OR type = $type)
      AND ($before_seq IS NULL OR seq < $before_seq)
    ORDER BY seq DESC
    LIMIT $limit
  `);

  // ── Get events since seq (forward resync) ──────────────────────────────
  // since_seq: return events with seq > since_seq ordered ASC.
  const getSessionEventsSince = db.query(`
    SELECT
      event_id, session_id, seq, ts, type, pool, tags_json, payload_json, provider, model
    FROM events
    WHERE session_id = $session_id
      AND seq > $since_seq
      AND ($type = '' OR type = $type)
    ORDER BY seq ASC
    LIMIT $limit
  `);

  // ── Session stats (cost, tokens, errors) ──────────────────────────────
  // A figure nobody reported is NULL, never 0 (REQ-020): SUM over no reported value is NULL.
  const getSessionStats = db.query(`
    SELECT
      SUM(CASE WHEN type = 'assistant_message' THEN json_extract(payload_json, '$.usage.total_tokens') END) AS total_tokens,
      SUM(CASE WHEN type = 'assistant_message' THEN json_extract(payload_json, '$.usage.input') END)        AS input_tokens,
      SUM(CASE WHEN type = 'assistant_message' THEN json_extract(payload_json, '$.usage.output') END)       AS output_tokens,
      SUM(CASE WHEN type = 'assistant_message' THEN json_extract(payload_json, '$.usage.cost_total') END)   AS total_cost,
      CASE WHEN COUNT(*) = 0 THEN NULL ELSE SUM(CASE WHEN type = 'error' THEN 1 ELSE 0 END) END AS error_count
    FROM events
    WHERE session_id = $session_id
  `);

  // ── Latest assistant_message context size ───────────────────────
  // latest_input ≈ "context tokens used right now" — the full prefix sent to
  // the model on the most recent turn, used as the numerator for the context
  // utilization bar.
  //
  // Formula: usage.input + usage.cache_read + usage.cache_write.
  //
  // This matches pi's own terminal context bar. Verified against a live
  // gemini-3.5-flash session: input=2832, cache_read=98125, cache_write=0,
  // window=1_000_000 → (2832+98125+0)/1_000_000 = 10.1% — exactly what pi
  // terminal showed. The earlier "input only" formula returned ~0.3% here
  // because Gemini caches almost the entire conversation prefix, so most of
  // the in-context tokens move into cache_read after turn 1.
  //
  // For uncached providers (e.g. deepseek), cache_read/cache_write are 0 so
  // the sum collapses to input — preserving the previously-verified
  // deepseek-v4-flash 9% match.
  //
  // The dedicated `cache r` / `cache w` subnav pills still show the cache
  // volume independently for cost-attribution analysis.
  const getSessionContext = db.query(`
    SELECT
      (COALESCE(json_extract(payload_json, '$.usage.input'),       0)
     + COALESCE(json_extract(payload_json, '$.usage.cache_read'),  0)
     + COALESCE(json_extract(payload_json, '$.usage.cache_write'), 0)) AS latest_input,
      ts AS latest_ts
    FROM events
    WHERE session_id = $session_id
      AND type = 'assistant_message'
      AND json_extract(payload_json, '$.usage.input') IS NOT NULL
    ORDER BY seq DESC
    LIMIT 1
  `);

  // ── Get single session ────────────────────────────────────────────────
  const getSession = db.query(`
    SELECT
      session_id, pool, agent_name, cwd, session_file, provider, model,
      first_ts, last_ts, event_count, tags_json
    FROM sessions
    WHERE session_id = $session_id
  `);

  // ── Totals for /health ──────────────────────────────────────────────────
  const countTotals = db.query(`
    SELECT
      (SELECT COUNT(*) FROM events) AS events_total,
      (SELECT COUNT(*) FROM sessions) AS sessions_total
  `);

  // ── Search sessions by text across multiple fields ────────────────
  const searchSessions = db.query(`
    SELECT
      session_id, pool,
      COALESCE(agent_name, '') AS agent_name,
      COALESCE(cwd, '') AS cwd,
      COALESCE(session_file, '') AS session_file,
      COALESCE(provider, '') AS provider,
      COALESCE(model, '') AS model,
      first_ts, last_ts, event_count,
      tags_json
    FROM sessions
    WHERE ($pool = '' OR pool = $pool)
      AND ($tag = '' OR EXISTS (
        SELECT 1 FROM json_each(tags_json) WHERE value = $tag
      ))
      AND ($model = '' OR model = $model)
      AND ($provider = '' OR provider = $provider)
      AND ($q = '' OR (
             agent_name LIKE $q
          OR model  LIKE $q
          OR provider  LIKE $q
          OR session_id  LIKE $q
          OR cwd  LIKE $q
          OR pool  LIKE $q
      ))
    ORDER BY last_ts DESC
    LIMIT $limit
    OFFSET $offset
  `);

  // ── Distinct models for filter dropdown ────────────────────────────
  const distinctModels = db.query(`
    SELECT DISTINCT model
    FROM sessions
    WHERE model IS NOT NULL AND model != ''
    ORDER BY model
  `);

  // ── Distinct providers for filter dropdown ─────────────────────────
  const distinctProviders = db.query(`
    SELECT DISTINCT provider
    FROM sessions
    WHERE provider IS NOT NULL AND provider != ''
    ORDER BY provider
  `);

  return {
    insertEvent,
    upsertSession,
    upsertSessionNoBump,
    listSessions,
    getSessionEvents,
    getSessionEventsSince,
    getSessionStats,
    getSessionContext,
    getSession,
    countTotals,
    searchSessions,
    distinctModels,
    distinctProviders,
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

export function toRow(e: ObsEvent): Record<string, unknown> {
  return {
    $event_id: e.event_id,
    $session_id: e.session_id,
    $seq: e.seq,
    $ts: e.ts,
    $type: e.type,
    $pool: e.pool ?? "default",
    $tags_json: JSON.stringify(e.tags ?? []),
    $payload_json: JSON.stringify(e.payload ?? {}),
    $provider: e.provider ?? null,
    $model: e.model ?? null,
  };
}

export function toSessionRow(e: ObsEvent): Record<string, unknown> {
  return {
    $session_id: e.session_id,
    $pool: e.pool ?? "default",
    $agent_name: e.agent_name ?? null,
    $cwd: e.cwd ?? null,
    $session_file: e.session_file ?? null,
    $provider: e.provider ?? null,
    $model: e.model ?? null,
    $ts: e.ts,
    $tags_json: JSON.stringify(e.tags ?? []),
  };
}

export function rowToSession(row: any): SessionSummary {
  let tags: string[] = [];
  try {
    tags = JSON.parse(row.tags_json ?? "[]");
  } catch {
    tags = [];
  }
  return {
    session_id: row.session_id,
    pool: row.pool,
    agent_name: row.agent_name || undefined,
    cwd: row.cwd || undefined,
    session_file: row.session_file || undefined,
    provider: row.provider || undefined,
    model: row.model || undefined,
    first_ts: row.first_ts,
    last_ts: row.last_ts,
    event_count: row.event_count,
    tags,
  };
}

export function rowToEvent(row: any): ObsEvent {
  let tags: string[] = [];
  try {
    tags = JSON.parse(row.tags_json ?? "[]");
  } catch {
    tags = [];
  }
  let payload: unknown = {};
  try {
    payload = JSON.parse(row.payload_json ?? "{}");
  } catch {
    payload = {};
  }
  return {
    event_id: row.event_id,
    ts: row.ts,
    type: row.type,
    session_id: row.session_id,
    cwd: row.cwd ?? "",
    pool: row.pool,
    tags,
    provider: row.provider ?? undefined,
    model: row.model ?? undefined,
    payload,
    seq: row.seq,
  } as ObsEvent;
}


// ─── The event store (producer, epoch and sequence; data-model.md Event) ─────
//
// A new file in owner-only local state. The old store file is never read, changed or removed (H-13).

const EVENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  producer_id      TEXT NOT NULL,
  producer_epoch   INTEGER NOT NULL,
  seq              INTEGER NOT NULL,
  envelope_version TEXT NOT NULL,
  source           TEXT NOT NULL,
  machine_id       TEXT NOT NULL,
  harness          TEXT,
  session_id       TEXT,
  project_id       TEXT,
  task_id          TEXT,
  occurred_at      TEXT NOT NULL,
  received_at      TEXT NOT NULL,
  kind             TEXT NOT NULL,
  name             TEXT NOT NULL,
  semconv_version  TEXT,
  payload_json     TEXT NOT NULL,
  locator          TEXT,
  rebuilt          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (producer_id, producer_epoch, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_ev_session_time ON events(session_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_ev_source ON events(source, received_at);
CREATE INDEX IF NOT EXISTS idx_ev_source_machine ON events(source, machine_id, received_at);
CREATE INDEX IF NOT EXISTS idx_ev_name_session ON events(name, session_id, occurred_at);
DROP INDEX IF EXISTS idx_ev_session;
DROP INDEX IF EXISTS idx_ev_name;
CREATE TABLE IF NOT EXISTS refusals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, refusal_reason TEXT NOT NULL,
  envelope_version TEXT, received_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS unknown_kinds (
  source TEXT NOT NULL, kind_given TEXT NOT NULL, count INTEGER NOT NULL, first_at TEXT NOT NULL, last_at TEXT NOT NULL,
  PRIMARY KEY (source, kind_given)
);
CREATE TABLE IF NOT EXISTS reused_sequences (
  producer_id TEXT NOT NULL, producer_epoch INTEGER NOT NULL, count INTEGER NOT NULL, first_at TEXT NOT NULL, last_at TEXT NOT NULL,
  PRIMARY KEY (producer_id, producer_epoch)
);
CREATE TABLE IF NOT EXISTS alerts (
  alert_id TEXT PRIMARY KEY, rule TEXT NOT NULL, subject TEXT NOT NULL, raised_at TEXT NOT NULL,
  delivery_state TEXT NOT NULL DEFAULT 'pending', delivered_at TEXT, closed_at TEXT
);
`;

export type StoredEvent = EnvelopeEvent & { received_at: string };
export type RefusalRow = { source: string; refusal_reason: RefusalReason; envelope_version: string | null; received_at: string };
export type AlertRow = { alert_id: string; rule: string; subject: string; raised_at: string; delivery_state: "pending" | "delivered" | "not_delivered"; delivered_at: string | null };

export interface EventStore {
  /** "ignored": the same event again (a resend). "reused": the same (producer, epoch, seq) carrying a different event; it is not stored and is counted. */
  insert(e: EnvelopeEvent, receivedAt: string): "accepted" | "ignored" | "reused";
  reusedSequences(): { producer_id: string; producer_epoch: number; count: number; first_at: string; last_at: string }[];
  countEvents(): number;
  countSessions(): number;
  allEvents(): StoredEvent[];
  /** The newest events by the instant `occurred_at` names (an offset is read as the instant it names), at most `limit` of them (all when absent),
   *  oldest of the window first, and how many matching events are older than the window. Filtered and cut by the query, never by loading the table. */
  latestEvents(f: { producer_id?: string; session_id?: string; kind?: string; limit?: number }): { events: StoredEvent[]; older: number };
  eventsOfSession(sessionId: string): StoredEvent[];
  recordRefusal(r: RefusalRow): void;
  refusals(): RefusalRow[];
  countUnknownKind(source: string, kind: string, at: string): void;
  unknownKinds(): { source: string; kind_given: string; count: number; first_at: string; last_at: string }[];
  insertAlert(a: AlertRow): boolean;
  openAlert(rule: string, subject: string): AlertRow | null;
  openAlertsOfRule(rule: string): AlertRow[];
  closeAlert(id: string, at: string): void;
  alerts(): AlertRow[];
  setAlertDelivery(id: string, state: AlertRow["delivery_state"], at: string | null): void;
  db: Database;
  close(): void;
}

function toStored(r: any): StoredEvent {
  const e: any = {
    envelope_version: r.envelope_version, producer_id: r.producer_id, producer_epoch: r.producer_epoch, seq: r.seq,
    source: r.source, machine_id: r.machine_id, occurred_at: r.occurred_at, received_at: r.received_at, kind: r.kind,
    name: r.name, payload: JSON.parse(r.payload_json), rebuilt: r.rebuilt === 1,
  };
  for (const k of ["harness", "session_id", "project_id", "task_id", "semconv_version", "locator"]) if (r[k] !== null) e[k] = r[k];
  return e;
}

export function openEventStore(path: string): EventStore {
  assertInsideGuard(path);
  ensureOwnerDir(dirname(path));
  try { if (lstatSync(path).isSymbolicLink()) throw new Error("store file is a link"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const db = new Database(path);
  try { chmodSync(path, 0o600); } catch { /* the folder is owner-only already */ }
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 5000");
  db.run(EVENT_SCHEMA);
  const ins = db.query(`INSERT OR IGNORE INTO events
    (producer_id, producer_epoch, seq, envelope_version, source, machine_id, harness, session_id, project_id, task_id,
     occurred_at, received_at, kind, name, semconv_version, payload_json, locator, rebuilt)
    VALUES ($producer_id, $producer_epoch, $seq, $envelope_version, $source, $machine_id, $harness, $session_id, $project_id, $task_id,
     $occurred_at, $received_at, $kind, $name, $semconv_version, $payload_json, $locator, $rebuilt)`);
  return {
    db,
    insert(e, receivedAt) {
      const r = ins.run({
        $producer_id: e.producer_id, $producer_epoch: e.producer_epoch, $seq: e.seq, $envelope_version: e.envelope_version,
        $source: e.source, $machine_id: e.machine_id, $harness: e.harness ?? null, $session_id: e.session_id ?? null,
        $project_id: e.project_id ?? null, $task_id: e.task_id ?? null, $occurred_at: e.occurred_at, $received_at: receivedAt,
        $kind: e.kind, $name: e.name, $semconv_version: e.semconv_version ?? null, $payload_json: JSON.stringify(e.payload),
        $locator: e.locator ?? null, $rebuilt: e.rebuilt ? 1 : 0,
      } as any);
      if (r.changes > 0) return "accepted";
      // The key is taken. A resend of the same event is a repeat; a different event under the same key is a reused sequence, and it is counted, not hidden.
      const old = db.query("SELECT name, machine_id, occurred_at, payload_json FROM events WHERE producer_id = $p AND producer_epoch = $e AND seq = $s")
        .get({ $p: e.producer_id, $e: e.producer_epoch, $s: e.seq } as any) as any;
      if (old && (old.name !== e.name || old.machine_id !== e.machine_id || old.occurred_at !== e.occurred_at)) {
        db.query(`INSERT INTO reused_sequences (producer_id, producer_epoch, count, first_at, last_at) VALUES ($p, $e, 1, $t, $t)
          ON CONFLICT(producer_id, producer_epoch) DO UPDATE SET count = count + 1, last_at = excluded.last_at`).run({ $p: e.producer_id, $e: e.producer_epoch, $t: receivedAt } as any);
        return "reused";
      }
      return "ignored";
    },
    reusedSequences: () => db.query("SELECT producer_id, producer_epoch, count, first_at, last_at FROM reused_sequences ORDER BY producer_id, producer_epoch").all() as any[],
    countEvents: () => (db.query("SELECT COUNT(*) AS n FROM events").get() as any).n,
    countSessions: () => (db.query("SELECT COUNT(DISTINCT session_id) AS n FROM events").get() as any).n,
    allEvents: () => (db.query("SELECT * FROM events ORDER BY producer_id, producer_epoch, seq").all() as any[]).map(toStored),
    latestEvents: (f) => db.transaction(() => {
      const where: string[] = [];
      const args: Record<string, unknown> = {};
      if (f.producer_id) { where.push("producer_id = $producer_id"); args.$producer_id = f.producer_id; }
      if (f.session_id) { where.push("session_id = $session_id"); args.$session_id = f.session_id; }
      if (f.kind) { where.push("kind = $kind"); args.$kind = f.kind; }
      const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const total = (db.query(`SELECT COUNT(*) AS n FROM events ${w}`).get(args as any) as any).n as number;
      // LIMIT -1 is no limit; the sort key repeats the primary key so the cut is the same on every read
      const rows = db.query(`SELECT * FROM events ${w} ORDER BY julianday(occurred_at) DESC, producer_id DESC, producer_epoch DESC, seq DESC LIMIT $limit`)
        .all({ ...args, $limit: f.limit ?? -1 } as any) as any[];
      return { events: rows.reverse().map(toStored), older: Math.max(0, total - rows.length) };
    })(),
    eventsOfSession: (id) => (db.query("SELECT * FROM events WHERE session_id = $id ORDER BY producer_id, producer_epoch, seq").all({ $id: id } as any) as any[]).map(toStored),
    recordRefusal(r) {
      db.query("INSERT INTO refusals (source, refusal_reason, envelope_version, received_at) VALUES ($s, $r, $v, $t)")
        .run({ $s: r.source, $r: r.refusal_reason, $v: r.envelope_version, $t: r.received_at } as any);
    },
    refusals: () => (db.query("SELECT source, refusal_reason, envelope_version, received_at FROM refusals ORDER BY id").all() as any[]),
    countUnknownKind(source, kind, at) {
      db.query(`INSERT INTO unknown_kinds (source, kind_given, count, first_at, last_at) VALUES ($s, $k, 1, $t, $t)
        ON CONFLICT(source, kind_given) DO UPDATE SET count = count + 1, last_at = excluded.last_at`).run({ $s: source, $k: kind, $t: at } as any);
    },
    unknownKinds: () => db.query("SELECT source, kind_given, count, first_at, last_at FROM unknown_kinds ORDER BY source, kind_given").all() as any[],
    insertAlert(a) {
      return db.query("INSERT OR IGNORE INTO alerts (alert_id, rule, subject, raised_at, delivery_state, delivered_at) VALUES ($i, $r, $s, $t, $d, $x)")
        .run({ $i: a.alert_id, $r: a.rule, $s: a.subject, $t: a.raised_at, $d: a.delivery_state, $x: a.delivered_at } as any).changes > 0;
    },
    openAlert: (rule, subject) => (db.query("SELECT * FROM alerts WHERE rule = $r AND subject = $s AND closed_at IS NULL LIMIT 1").get({ $r: rule, $s: subject } as any) as any) ?? null,
    openAlertsOfRule: (rule) => db.query("SELECT alert_id, rule, subject, raised_at, delivery_state, delivered_at FROM alerts WHERE rule = $r AND closed_at IS NULL").all({ $r: rule } as any) as any[],
    closeAlert(id, at) { db.query("UPDATE alerts SET closed_at = $t WHERE alert_id = $i").run({ $t: at, $i: id } as any); },
    alerts: () => db.query("SELECT alert_id, rule, subject, raised_at, delivery_state, delivered_at FROM alerts ORDER BY raised_at, alert_id").all() as any[],
    setAlertDelivery(id, state, at) {
      db.query("UPDATE alerts SET delivery_state = $s, delivered_at = $t WHERE alert_id = $i").run({ $s: state, $t: at, $i: id } as any);
    },
    close: () => db.close(),
  };
}

export type SessionRow = {
  session_id: string; harness: string; machine_id: string; project_id: string | "unavailable"; model: string | "unavailable";
  provider: string | "unavailable"; effort: string | "unavailable"; started_at: string; ended_at: string | "unavailable";
  state: "ended" | "unavailable"; locator: string | "unavailable"; session_class: string; header_seen: string;
};

/** The shared Session row, derived from the session's events alone (data-model.md, Session). It holds no folder and no file path. */
export function deriveSession(events: StoredEvent[], sessionId: string): SessionRow | null {
  const evs = events.filter((e) => e.session_id === sessionId)
    .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.producer_epoch - b.producer_epoch || a.seq - b.seq);
  if (evs.length === 0) return null;
  const latest = (f: (e: StoredEvent) => unknown): string | "unavailable" => {
    for (let i = evs.length - 1; i >= 0; i--) { const v = f(evs[i]); if (typeof v === "string" && v) return v; }
    return "unavailable";
  };
  const start = evs.find((e) => e.name === "session.start");
  const end = [...evs].reverse().find((e) => e.name === "session.end");
  return {
    session_id: sessionId,
    harness: latest((e) => e.harness) === "unavailable" ? evs[0].source : latest((e) => e.harness),
    machine_id: evs[0].machine_id,
    project_id: latest((e) => e.project_id),
    model: latest((e) => (e.payload as any).model),
    provider: latest((e) => (e.payload as any).provider),
    effort: latest((e) => (e.payload as any).effort),
    started_at: (start ?? evs[0]).occurred_at,
    ended_at: end ? end.occurred_at : "unavailable",
    state: end ? "ended" : "unavailable",
    locator: latest((e) => e.locator),
    session_class: latest((e) => (e.payload as any).session_class),
    header_seen: latest((e) => (e.payload as any).header_state),
  };
}

export type ToolCallRecord = {
  session_id: string; tool_call_id: string; tool_name: string; started_at: string | "unavailable";
  ended_at: string | "unavailable"; outcome: "succeeded" | "failed" | "unknown"; failure_type: string | null;
};

/** The Tool call records of one session, derived from its tool.start and tool.end events; no argument or result body is carried (REQ-012). */
export function toolCallRecords(events: StoredEvent[], sessionId: string): ToolCallRecord[] {
  const by = new Map<string, ToolCallRecord>();
  const ordered = events.filter((e) => e.session_id === sessionId && (e.name === "tool.start" || e.name === "tool.end"))
    .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.seq - b.seq);
  for (const e of ordered) {
    const p = e.payload as any;
    const id = typeof p.tool_call_id === "string" ? p.tool_call_id : `${e.producer_id}:${e.producer_epoch}:${e.seq}`;
    const rec = by.get(id) ?? { session_id: sessionId, tool_call_id: id, tool_name: "", started_at: "unavailable", ended_at: "unavailable", outcome: "unknown", failure_type: null } as ToolCallRecord;
    if (typeof p.tool_name === "string" && p.tool_name) rec.tool_name = p.tool_name;
    if (e.name === "tool.start") rec.started_at = e.occurred_at;
    else {
      rec.ended_at = e.occurred_at;
      rec.outcome = p.tool_outcome === "succeeded" || p.tool_outcome === "failed" ? p.tool_outcome : "unknown";
      rec.failure_type = rec.outcome === "failed" ? (typeof p.failure_type === "string" && p.failure_type ? p.failure_type : "error") : null;
    }
    by.set(id, rec);
  }
  return [...by.values()];
}
