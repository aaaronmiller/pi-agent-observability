import type { Database } from "bun:sqlite";

/**
 * The loop that replays stored events to a reconnecting stream (Last-Event-ID), kept apart from the server so its rules can be tested
 * without a server. It sends rows in order and stops, with a closing frame, at one of two limits: `maxEvents` rows examined, or the
 * stream's byte budget for the window. Rules (independent check 8, finding 1):
 *  - a stored event whose frame is larger than the whole budget is sent as a `skipped` frame that carries its id, so the client's last id
 *    moves past it (the live path does the same);
 *  - the stream is closed for the budget only after at least one frame was sent in this round, so every reconnect makes progress, and the
 *    first frame is let in even if the hello frame already used part of the window.
 */
export const REPLAY_CUT_REASON = "replay is larger than one stream carries; reconnect with the last id received";

export interface ReplayIO {
  /** Rows after the client's last id, in id order, one more than `maxEvents` at most; may be a lazy iterator. */
  rows: Iterable<{ rid: number }>;
  maxEvents: number;
  queueBytes: number;
  /** The full event frame (with its `id:` line) of a row, or null when the row is known to be larger than the budget without reading it. */
  frameOf(row: any): string | null;
  /** Bytes already given to the stream in the current window. */
  windowBytes(): number;
  /** Gives the frame to the stream; `first` is true for the first frame of this round. False when the stream is closed. */
  push(frame: string, first: boolean): boolean;
  close(reason: string): void;
}

export function skippedFrame(id?: number | string): string {
  return `${id === undefined ? "" : `id: ${id}\n`}event: skipped\ndata: {"reason":"event larger than the stream budget"}\n\n`;
}

/** Runs the replay; returns how many frames were sent. */
export function runReplay(io: ReplayIO): number {
  const enc = new TextEncoder();
  let sent = 0, seen = 0;
  for (const row of io.rows) {
    if (seen >= io.maxEvents) { io.close(REPLAY_CUT_REASON); return sent; }
    seen++;
    let frame = io.frameOf(row);
    let bytes = frame === null ? Infinity : enc.encode(frame).byteLength;
    if (frame === null || bytes > io.queueBytes) { frame = skippedFrame(row.rid); bytes = enc.encode(frame).byteLength; }
    if (sent > 0 && io.windowBytes() + bytes > io.queueBytes) { io.close(REPLAY_CUT_REASON); return sent; }
    if (!io.push(frame, sent === 0)) return sent;
    sent++;
  }
  return sent;
}

/**
 * The stored events after `last` that match the filters, as a lazy iterator in id order: the replay pulls only as many rows as it sends,
 * so a reconnect no longer loads every candidate row (a replay of 5000 events of 200 KB was about 1 GB). A payload larger than the whole
 * stream budget is not read out of the store: its row comes back with `payload_json` null (the replay sends it as a skipped frame).
 */
/**
 * One statement per filter shape, so each filter is a plain `column = value` the planner can answer from idx_events_pool_id or
 * idx_events_session_id in id order. The earlier single statement (`$pool IS NULL OR pool = $pool`) could not use an index, so every
 * selective reconnect scanned the rest of the table on the event loop. A tag has no index: its query walks ids in order and stops at the limit.
 */
export function replaySql(pool: boolean, session: boolean, tag: boolean): string {
  return `
  SELECT id AS rid, event_id, session_id, seq, ts, type, pool, tags_json, provider, model,
         CASE WHEN length(CAST(payload_json AS BLOB)) > $cap THEN NULL ELSE payload_json END AS payload_json
  FROM events
  WHERE id > $last${pool ? " AND pool = $pool" : ""}${session ? " AND session_id = $session" : ""}${tag ? " AND EXISTS (SELECT 1 FROM json_each(tags_json) WHERE value = $tag)" : ""}
  ORDER BY id ASC
  LIMIT $limit`;
}

export function* replayRows(db: Database, p: { last: number; pool?: string; session?: string; tag?: string; limit: number; queueBytes: number }): Generator<any> {
  // A statement of its own, finalized when the replay stops early: an iteration left open on a shared (cached) statement makes its next use fail.
  const st = db.prepare(replaySql(p.pool !== undefined, p.session !== undefined, p.tag !== undefined));
  try { yield* st.iterate({ $last: p.last, ...(p.pool !== undefined ? { $pool: p.pool } : {}), ...(p.session !== undefined ? { $session: p.session } : {}), ...(p.tag !== undefined ? { $tag: p.tag } : {}), $limit: p.limit, $cap: p.queueBytes } as any); } finally { st.finalize(); }
}
