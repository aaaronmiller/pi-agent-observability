/**
 * Gap tracking and the recovered-event report (REQ-019, REQ-166).
 * A gap is a range of sequence numbers missing within one producer and epoch. A late event that
 * fills a gap shrinks it; one that fills it whole leaves a disorder record (arrived out of order,
 * nothing missing). A new epoch is neither. Each gap is also stored as a `risk` event and each
 * report as a `recovery` event, so the store stays the one record.
 */
import type { EventStore } from "../db.js";
import { recordOwnEvent } from "../intake.js";

export type Gap = {
  producer_id: string; producer_epoch: number; missing_from: number; missing_to: number;
  found_at: string; disorder: boolean; recovered_from: number | null; recovered_to: number | null;
};

const SCHEMA = `CREATE TABLE IF NOT EXISTS gaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT, producer_id TEXT NOT NULL, producer_epoch INTEGER NOT NULL,
  missing_from INTEGER NOT NULL, missing_to INTEGER NOT NULL, found_at TEXT NOT NULL, disorder INTEGER NOT NULL DEFAULT 0,
  rec_from INTEGER, rec_to INTEGER);
CREATE INDEX IF NOT EXISTS idx_gaps_key ON gaps(producer_id, producer_epoch);`;

const ready = new WeakSet<object>();
function ensure(store: EventStore) {
  if (ready.has(store)) return;
  store.db.run(SCHEMA);
  // Tables made inside a transaction are undone with it when it is rolled back, so they count as made only outside one (2026-12-17:
  // a first batch that failed left "no such table: gaps" for every later batch until the store was restarted).
  if (!store.db.inTransaction) ready.add(store);
}

/** Makes the gap tables before a batch's transaction begins, so a batch that is rolled back cannot take them with it. */
export function ensureGapTables(store: EventStore): void { ensure(store); }

const toGap = (r: any): Gap => ({
  producer_id: r.producer_id, producer_epoch: r.producer_epoch, missing_from: r.missing_from, missing_to: r.missing_to,
  found_at: r.found_at, disorder: r.disorder === 1, recovered_from: r.rec_from, recovered_to: r.rec_to,
});

export function gapsOf(store: EventStore): Gap[] {
  ensure(store);
  return (store.db.query("SELECT * FROM gaps ORDER BY id").all() as any[]).map(toGap);
}

/** Called once for each newly stored event, after it was inserted. */
export function trackArrival(store: EventStore, producer: string, epoch: number, seq: number, at: string): void {
  ensure(store);
  const db = store.db;
  const other = db.query("SELECT MAX(seq) AS m FROM events WHERE producer_id = $p AND producer_epoch = $e AND seq <> $s")
    .get({ $p: producer, $e: epoch, $s: seq } as any) as any;
  const max: number | null = other?.m ?? null;
  if (max === null) return; // first event of this epoch: nothing before it to miss
  if (seq > max + 1) {
    db.query("INSERT INTO gaps (producer_id, producer_epoch, missing_from, missing_to, found_at) VALUES ($p, $e, $a, $b, $t)")
      .run({ $p: producer, $e: epoch, $a: max + 1, $b: seq - 1, $t: at } as any);
    recordOwnEvent(store, "gap.found", "risk", { producer_id: producer, producer_epoch: epoch, missing_from: max + 1, missing_to: seq - 1 }, at);
    return;
  }
  if (seq < max) {
    const g = db.query("SELECT * FROM gaps WHERE producer_id = $p AND producer_epoch = $e AND disorder = 0 AND missing_from <= $s AND missing_to >= $s LIMIT 1")
      .get({ $p: producer, $e: epoch, $s: seq } as any) as any;
    if (!g) return;
    const recFrom = Math.min(g.rec_from ?? seq, seq), recTo = Math.max(g.rec_to ?? seq, seq);
    if (g.missing_from === g.missing_to) {
      db.query("UPDATE gaps SET disorder = 1, rec_from = $a, rec_to = $b WHERE id = $i").run({ $a: recFrom, $b: recTo, $i: g.id } as any);
    } else if (seq === g.missing_from) {
      db.query("UPDATE gaps SET missing_from = $a, rec_from = $r, rec_to = $q WHERE id = $i").run({ $a: seq + 1, $r: recFrom, $q: recTo, $i: g.id } as any);
    } else if (seq === g.missing_to) {
      db.query("UPDATE gaps SET missing_to = $a, rec_from = $r, rec_to = $q WHERE id = $i").run({ $a: seq - 1, $r: recFrom, $q: recTo, $i: g.id } as any);
    } else {
      db.query("UPDATE gaps SET missing_to = $a, rec_from = $r, rec_to = $q WHERE id = $i").run({ $a: seq - 1, $r: recFrom, $q: recTo, $i: g.id } as any);
      db.query("INSERT INTO gaps (producer_id, producer_epoch, missing_from, missing_to, found_at) VALUES ($p, $e, $a, $b, $t)")
        .run({ $p: producer, $e: epoch, $a: seq + 1, $b: g.missing_to, $t: g.found_at } as any);
    }
  }
}

export type RecoveredReport = {
  producer_id: string; producer_epoch: number; recovered_from: number | null; recovered_to: number | null;
  remaining_gap_count: number; reported_at: string;
};

/** What was recovered and what is still missing for one producer and epoch; also stored as a `recovery` event. */
export function recoveredReport(store: EventStore, producer: string, epoch: number, now: () => string = () => new Date().toISOString()): RecoveredReport {
  ensure(store);
  const rows = (store.db.query("SELECT * FROM gaps WHERE producer_id = $p AND producer_epoch = $e").all({ $p: producer, $e: epoch } as any) as any[]);
  const recs = rows.filter((r) => r.rec_from !== null);
  const reported_at = now();
  const report: RecoveredReport = {
    producer_id: producer, producer_epoch: epoch,
    recovered_from: recs.length ? Math.min(...recs.map((r) => r.rec_from)) : null,
    recovered_to: recs.length ? Math.max(...recs.map((r) => r.rec_to)) : null,
    remaining_gap_count: rows.filter((r) => r.disorder === 0).reduce((n, r) => n + (r.missing_to - r.missing_from + 1), 0),
    reported_at,
  };
  recordOwnEvent(store, "recovery.recovered", "recovery", { ...report }, reported_at);
  return report;
}
