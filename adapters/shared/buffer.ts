/**
 * Capture buffer (REQ-146): an append-only file in an owner-only folder, one per producer. Emitting
 * appends one line and never waits on the store. The file is bounded by `capture_buffer_size`; when
 * it is full the oldest captures are dropped and one capture-loss record states the machine, the
 * session, the sequence range and the count, each time. The loss is also written into the buffer as
 * a `risk` event so it reaches the store. Buffered events leave only when the store has taken them.
 *
 * Emitting only appends: it never compacts, counts or rewrites, so its cost does not depend on the size of the file (review 4,
 * finding 1). Keeping the file within its limit is a separate bounded step, `maintain()`, run by whoever drains the buffer (a
 * hook adapter before its send, the extension on its flush timer). One step does one small piece of work under the lock (at most one
 * chunk is read, parsed or copied) and the work resumes from saved marks, so no step is long and a process that ends mid-way
 * loses nothing. Three kinds of step, in this order: (1) while more than the limit waits, the oldest records are dropped by moving
 * the head forward, one chunk at a time, their loss counted per session in one pass into a small record; (2) when the dropping
 * has brought the file to three quarters of the limit, one capture-loss event per session is appended; (3) when the file holds
 * a large consumed prefix or is larger than the limit, the waiting part is copied into a new file one chunk at a time and swapped
 * in with one rename. The file may exceed its limit for a short while (the steps catch up within a few drains); it never stops the emit.
 *
 * Taking events out does not rewrite the file: a small head record next to it names the file (its inode) and the byte
 * offset up to which the store has taken events. A reader starts at the offset; the consumed prefix is dropped when the
 * file is next rewritten (a compaction, or when nothing is left). The head record is written in place with no
 * fsync, and it is only ever behind the truth: a crash after a send and before the head moves leaves the events in the
 * buffer, so they are sent again (the store drops a repeat) and never lost. A head that does not belong to the file
 * (another inode after a rewrite, a torn or damaged record, an offset past the end or not at a line start) counts as zero.
 */
import { closeSync, readSync, statSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { atomicWriteOwnerOnly, ensureOwnerDir, openOwnerAppend, openOwnerRead, ownerFileSize, promoteOwnerFile, readAt, readOwnerFile, removeOwnerFile, removeStaleTemps, withLock, writeOwnerInPlace, writeOwnerRecord } from "./safe-fs.ts";

export type CaptureLoss = {
  machine_id: string; session_id: string; from_seq: number; to_seq: number; count_dropped: number; recorded_at: string;
};
export type BufferOptions = {
  limitBytes: number;
  machineId: string;
  lossEvent: (loss: CaptureLoss) => Record<string, any>;
  now?: () => string;
};

/** How much of the limit a compaction leaves in the file. */
const COMPACT_TO = 0.75;

const key = (e: any) => `${e.producer_id}\u0000${e.producer_epoch}\u0000${e.seq}`;

const CHUNK = 256 * 1024;
/** A consumed prefix is cut away once it is at least this large and at least as large as what remains, so the copy is paid for by the bytes it frees. */
const STALE_TEMP_MS = 5 * 60 * 1000;
const TRIM_MIN = 4 * 1024 * 1024;
/** What one maintenance step reads, parses or copies at most (a record longer than this is read whole, up to MAX_LINE). */
const STEP_BYTES = 256 * 1024;
const MAX_LINE = 16 * 1024 * 1024;
/** An ack that has to remove records from the middle rewrites the waiting part only when it is no larger than this; otherwise the records are sent again (the store drops a repeat). */
const SPARSE_MAX = 1024 * 1024;
/** Sessions whose losses are counted one by one while dropping; the rest are counted together under the empty session. */
const MAX_LOSS_SESSIONS = 64;
/** The lock is waited for this long by an emit, an ack or a count; a step of maintenance waits only briefly and tries again at the next drain. */
const LOCK_WAIT_MS = 15_000;
const MAINTAIN_LOCK_WAIT_MS = 25;

/** Counts of what the dropping took, per session: `s` the captures newly dropped, `c` the loss records that were in the dropped part (carried into the new loss event, not counted again as a new loss). */
type Range = [number, number, number];
type LossMark = { ino: number; upTo: number; s: Record<string, Range>; c: Record<string, Range> };

type Line = { text: string; end: number };
type Counted = { ino: number; size: number; head: number; count: number };

const pad = (n: number) => String(n).padStart(20, "0");
const check = (ino: number, off: number) => String(((off % 4294967291) * 2654435761 + ino) % 4294967291).padStart(10, "0");

export class CaptureBuffer {
  readonly path: string;
  readonly losses: CaptureLoss[] = [];
  /** What the upkeep has done in this process: steps run, and the most bytes one step read from the file (tests check that no step reads more than a chunk). */
  readonly stats = { steps: 0, maxStepBytes: 0 };
  private stepBytes = 0;
  private readonly headPath: string;
  private readonly lossPath: string;
  private readonly copyPath: string;
  private readonly copyRecPath: string;
  private counted: Counted | null = null;
  private swept = false;
  constructor(private readonly dir: string, producer: string, private readonly o: BufferOptions) {
    ensureOwnerDir(dir);
    this.path = join(dir, `${producer.replace(/[^A-Za-z0-9._-]/g, "_")}.ndjson`);
    this.headPath = `${this.path}.head`;
    this.lossPath = `${this.path}.loss`;
    this.copyPath = `${this.path}.compact`;
    this.copyRecPath = `${this.path}.compact.rec`;
  }

  /** The buffer's lock is held for every append, bounded maintenance step and removal, so no process rewrites the file under another. */
  private locked<T>(f: () => T, waitMs = LOCK_WAIT_MS): T { return withLock(this.dir, f, waitMs); }

  /** The byte offset the store has taken events up to, for the file with this inode and size; zero when the record is missing or does not fit the file. */
  private readHead(fd: number, ino: number, size: number): number {
    let text: string | null = null;
    try { text = readOwnerFile(this.headPath, 256); } catch { return 0; }
    const m = text === null ? null : /^(\d{20}) (\d{20}) (\d{10})\n$/.exec(text);
    if (!m) return 0;
    const hino = Number(m[1]), off = Number(m[2]);
    if (hino !== ino || m[3] !== check(hino, off) || !Number.isSafeInteger(off) || off > size) return 0;
    if (off > 0 && readAt(fd, off - 1, 1)[0] !== 0x0a) return 0;
    return off;
  }

  private writeHead(ino: number, off: number): void {
    writeOwnerInPlace(this.headPath, `${pad(ino)} ${pad(off)} ${check(ino, off)}\n`);
  }

  /**
   * Whole lines from `from`, at most `max` parseable ones, read in chunks so that no more of the file is read than that needs.
   * An unparseable line (a torn record) is skipped; its bytes count as consumed once a later line is taken.
   */
  private scan(fd: number, from: number, size: number, max: number): Line[] {
    const out: Line[] = [];
    let pos = from;
    let carry = Buffer.alloc(0);
    let carryStart = from;
    while (out.length < max && pos < size) {
      const chunk = readAt(fd, pos, Math.min(CHUNK, size - pos));
      if (chunk.length === 0) break;
      pos += chunk.length;
      let buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let at = 0;
      for (;;) {
        const nl = buf.indexOf(0x0a, at);
        if (nl < 0) break;
        const text = buf.subarray(at, nl).toString("utf8");
        at = nl + 1;
        if (text) { try { JSON.parse(text); out.push({ text, end: carryStart + at }); if (out.length >= max) return out; } catch { /* a torn record is skipped */ } }
      }
      carryStart += at;
      carry = buf.subarray(at);
      buf = carry;
    }
    if (out.length < max && carry.length) { // a last record with no newline: taken only when it is whole
      const text = carry.toString("utf8");
      try { JSON.parse(text); out.push({ text, end: size }); } catch { /* torn */ }
    }
    return out;
  }

  append(event: Record<string, any>): void { this.appendWith(() => event); }

  /**
   * Builds the record (so its sequence number is taken) and appends it under one lock: the file order is
   * the sequence order across processes. The record is written in one call to a no-follow, owner-only,
   * append-mode file; a torn last record from a crash is closed with a newline first, so it cannot join the next.
   * Nothing else happens here: no size check, no count, no compaction (see the header).
   */
  appendWith(build: () => Record<string, any>): Record<string, any> {
    return this.locked(() => {
      const event = build();
      this.appendLineLocked(event);
      return event;
    });
  }

  private appendLineLocked(event: Record<string, any>): void {
    const { fd, size, ino } = openOwnerAppend(this.path);
    try {
      let torn = false;
      if (size > 0) { const one = Buffer.alloc(1); readSync(fd, one, 0, 1, size - 1); torn = one[0] !== 0x0a; }
      const line = (torn ? "\n" : "") + JSON.stringify(event) + "\n";
      writeSync(fd, line);
      const c = this.counted;
      if (c && c.ino === ino && c.size === size) this.counted = { ...c, size: size + Buffer.byteLength(line), count: c.count + 1 };
    } finally { closeSync(fd); }
  }

  /** Rewrites the file from `bytes` (the unconsumed part) and points the head at the start of the new file. */
  private replaceLocked(bytes: Buffer | string): void {
    atomicWriteOwnerOnly(this.path, bytes);
    this.counted = null;
    this.writeHead(statSync(this.path).ino, 0);
  }

  private readLossMark(): LossMark | null {
    try {
      const text = readOwnerFile(this.lossPath, 256 * 1024);
      if (text === null) return null;
      const m = JSON.parse(text.split("\n", 1)[0]);
      if (!m || typeof m !== "object" || !Number.isSafeInteger(m.ino) || !Number.isSafeInteger(m.upTo) || !m.s || typeof m.s !== "object" || !m.c || typeof m.c !== "object") return null;
      return m as LossMark;
    } catch { return null; }
  }

  private writeLossMark(m: LossMark): void { writeOwnerRecord(this.lossPath, JSON.stringify(m)); }

  /** Whole lines (each ending in a newline) from `from`, reading `maxBytes` first and more only when one record is longer than that. */
  private wholeLines(fd: number, from: number, size: number, maxBytes: number): { start: number; end: number; text: string }[] {
    let want = Math.min(maxBytes, size - from);
    for (;;) {
      const buf = readAt(fd, from, want);
      this.stepBytes += buf.length;
      const out: { start: number; end: number; text: string }[] = [];
      let at = 0;
      for (;;) {
        const nl = buf.indexOf(0x0a, at);
        if (nl < 0) break;
        out.push({ start: from + at, end: from + nl + 1, text: buf.subarray(at, nl).toString("utf8") });
        at = nl + 1;
      }
      if (out.length > 0 || from + want >= size || want >= MAX_LINE) return out;
      want = Math.min(want * 4, MAX_LINE, size - from);
    }
  }

  /**
   * One piece of maintenance, under the lock: drops one chunk of the oldest records, or writes the loss events of a finished
   * dropping, or copies one chunk of the waiting part into the new file. Returns false when there is nothing to do.
   */
  private stepLocked(): boolean {
    const opened = openOwnerRead(this.path);
    if (!opened) return false;
    this.stepBytes = 0;
    try {
      const head = this.readHead(opened.fd, opened.ino, opened.size);
      const logical = opened.size - head;
      const target = Math.floor(this.o.limitBytes * COMPACT_TO);
      const mark = this.readLossMark();
      const counting = mark !== null && (Object.keys(mark.s).length > 0 || Object.keys(mark.c).length > 0);
      if (logical > this.o.limitBytes || counting) {
        if (logical > target && this.dropStep(opened, head, mark, target)) return true;
        if (counting) { this.writeLossEvents(mark!); return true; }
      }
      const prefix = head, remaining = opened.size - head;
      if (head > 0 && (opened.size > this.o.limitBytes || (prefix >= TRIM_MIN && prefix >= remaining))) {
        this.copyStep(opened, head);
        return true;
      }
      return false;
    } finally { closeSync(opened.fd); this.stats.steps++; this.stats.maxStepBytes = Math.max(this.stats.maxStepBytes, this.stepBytes); }
  }

  /** Moves the head over the oldest records until the waiting part is down to `target` or one chunk is done; their losses are counted into the mark first. */
  private dropStep(opened: { fd: number; size: number; ino: number }, head: number, mark: LossMark | null, target: number): boolean {
    let m: LossMark = { ino: opened.ino, upTo: head, s: mark ? mark.s : {}, c: mark ? mark.c : {} };
    if (mark && mark.ino === opened.ino && mark.upTo > head && mark.upTo <= opened.size) { // a crash after the mark and before the head: finish the move
      this.writeHead(opened.ino, mark.upTo);
      return true;
    }
    let logical = opened.size - head;
    let upTo = head;
    const lines = this.wholeLines(opened.fd, head, opened.size, STEP_BYTES);
    for (const l of lines) {
      if (logical <= target) break;
      if (l.end >= opened.size) break; // the newest record is never dropped
      let ev: any = null;
      if (l.text) { try { ev = JSON.parse(l.text); } catch { ev = null; } }
      if (ev && typeof ev === "object") this.countLoss(m, ev);
      logical -= l.end - l.start;
      upTo = l.end;
    }
    if (upTo === head) return false;
    m = { ino: opened.ino, upTo, s: m.s, c: m.c };
    this.writeLossMark(m);   // the mark first: a crash between the two leaves the head behind, which the next step finishes
    this.writeHead(opened.ino, upTo);
    this.counted = null;
    return true;
  }

  /** Adds one dropped record to the counts: an earlier loss record is carried with its own range and count, not counted as a new loss. */
  private countLoss(m: LossMark, ev: any): void {
    const carried = ev.name === "capture.loss" && ev.payload && typeof ev.payload === "object";
    const into = carried ? m.c : m.s;
    let session = String(carried ? (ev.payload.session_id ?? ev.session_id ?? "") : (ev.session_id ?? ""));
    if (!(session in into) && Object.keys(into).length >= MAX_LOSS_SESSIONS) session = "";
    const from = carried ? Number(ev.payload.from_seq) : Number(ev.seq);
    const to = carried ? Number(ev.payload.to_seq) : Number(ev.seq);
    const count = carried ? Number(ev.payload.count_dropped) : 1;
    if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(count)) return;
    const cur = into[session];
    into[session] = cur ? [Math.min(cur[0], from), Math.max(cur[1], to), cur[2] + count] : [from, to, count];
  }

  /** Appends one capture-loss event per session counted by the dropping (its range and count include the loss records that were dropped with it), then clears the counts. */
  private writeLossEvents(m: LossMark): void {
    const at = (this.o.now ?? (() => new Date().toISOString()))();
    const made: { loss: CaptureLoss; fresh: boolean }[] = [];
    for (const session of new Set([...Object.keys(m.s), ...Object.keys(m.c)])) {
      const n = m.s[session], c = m.c[session];
      const r: Range = n && c ? [Math.min(n[0], c[0]), Math.max(n[1], c[1]), n[2] + c[2]] : (n ?? c);
      made.push({ loss: { machine_id: this.o.machineId, session_id: session, from_seq: r[0], to_seq: r[1], count_dropped: r[2], recorded_at: at }, fresh: !!n });
    }
    for (const { loss, fresh } of made) {
      this.appendLineLocked(this.o.lossEvent(loss));
      if (fresh) { const n = m.s[loss.session_id]; this.losses.push({ ...loss, from_seq: n[0], to_seq: n[1], count_dropped: n[2] }); }
    }
    this.writeLossMark({ ino: m.ino, upTo: m.upTo, s: {}, c: {} });
    this.counted = null;
  }

  /**
   * Copies the next chunk of the waiting part into a new file; when the copy reaches the end, swaps it in with one rename and
   * points the head at the same record. Returns true when the swap was done. The copy is tied to the inode it started from; any
   * other rewrite of the file in between (a full drain, a sparse ack) cancels it and it starts again.
   */
  private copyStep(opened: { fd: number; size: number; ino: number }, head: number): boolean {
    let start = -1;
    try {
      const text = readOwnerFile(this.copyRecPath, 128);
      const m = text === null ? null : /^(\d+) (\d+)\n?/.exec(text);
      if (m && Number(m[1]) === opened.ino && Number(m[2]) <= head) start = Number(m[2]);
    } catch { start = -1; }
    let tmpSize = -1;
    if (start >= 0) tmpSize = ownerFileSize(this.copyPath);
    if (start < 0 || tmpSize < 0 || start + tmpSize > opened.size) { // no copy under way, or one that no longer fits this file: begin again from the head
      removeOwnerFile(this.copyPath); removeOwnerFile(this.copyRecPath);
      const t = openOwnerAppend(this.copyPath); closeSync(t.fd);
      writeOwnerRecord(this.copyRecPath, `${opened.ino} ${head}`);
      start = head; tmpSize = 0;
    }
    const cursor = start + tmpSize;
    const n = Math.min(STEP_BYTES, opened.size - cursor);
    if (n > 0) {
      const data = readAt(opened.fd, cursor, n);
      this.stepBytes += data.length;
      const t = openOwnerAppend(this.copyPath);
      try { let off = 0; while (off < data.length) off += writeSync(t.fd, data, off, data.length - off); } finally { closeSync(t.fd); }
    }
    if (cursor + n < opened.size) return false;
    promoteOwnerFile(this.copyPath, this.path);
    removeOwnerFile(this.copyRecPath);
    this.counted = null;
    this.writeHead(statSync(this.path).ino, Math.max(0, head - start));
    return true;
  }

  /**
   * Bounded maintenance: runs steps until nothing is left to do or `budgetMs` has passed. Never throws on a busy lock (it tries
   * again at the next drain). Returns how many steps ran.
   */
  maintain(budgetMs = 10): number {
    // Once per process, at the first upkeep: temporary files a crashed write left behind (one was 37 MB) are removed when they are over five minutes old.
    if (!this.swept) { this.swept = true; try { removeStaleTemps(this.dir, `${basename(this.path)}.`, STALE_TEMP_MS); } catch { /* tidying never blocks upkeep */ } }
    const t0 = performance.now();
    let steps = 0;
    for (;;) {
      let did = false;
      try { did = this.locked(() => this.stepLocked(), MAINTAIN_LOCK_WAIT_MS); } catch (e) { if ((e as Error).message === "state lock busy") return steps; throw e; }
      if (!did) return steps;
      steps++;
      if (performance.now() - t0 >= budgetMs) return steps;
    }
  }

  /** Runs maintenance to the end (no time bound): for tests and for a start-up tidy. */
  settle(maxSteps = 1_000_000): number {
    let steps = 0;
    while (steps < maxSteps && this.maintain(60_000) > 0) steps++;
    return steps;
  }

  /** True when at least one whole record waits; reads no more than the first chunk. */
  hasWaiting(): boolean { return this.peek(1).length > 0; }

  /** How many whole records wait. Exact: counted by parsing once, then kept up to date by this process's own appends and acks and recounted when the file or its head has changed. */
  count(): number {
    return this.locked(() => {
      const opened = openOwnerRead(this.path);
      if (!opened) return 0;
      try {
        const head = this.readHead(opened.fd, opened.ino, opened.size);
        const c = this.counted;
        if (c && c.ino === opened.ino && c.size === opened.size && c.head === head) return c.count;
        let n = 0, from = head;
        for (;;) { // counted in steps so no more than one step of records is held at a time
          const got = this.scan(opened.fd, from, opened.size, 5000);
          n += got.length;
          if (got.length < 5000) break;
          from = got[got.length - 1].end;
        }
        this.counted = { ino: opened.ino, size: opened.size, head, count: n };
        return n;
      } finally { closeSync(opened.fd); }
    });
  }

  /** The first n whole records that have not been taken, reading no more of the file than that needs. */
  peek(n: number): Record<string, any>[] {
    return this.locked(() => {
      const opened = openOwnerRead(this.path);
      if (!opened) return [];
      try {
        const head = this.readHead(opened.fd, opened.ino, opened.size);
        return this.scan(opened.fd, head, opened.size, n).map((l) => JSON.parse(l.text));
      } finally { closeSync(opened.fd); }
    });
  }

  /**
   * Removes the events the store has taken, by identity, and only those that are still waiting. The usual case moves only the head
   * record. Events of `sent` that another drainer already acked (they are before the head) are skipped, so a second ack of one batch
   * does nothing and never rewrites the file. An event taken from the middle of the waiting part is removed by rewriting the waiting
   * part only when that part is small; a larger one keeps it, and it is sent again (the store drops a repeat), never lost.
   */
  ack(sent: Record<string, any>[]): void {
    if (sent.length === 0) return;
    this.locked(() => {
      const opened = openOwnerRead(this.path);
      if (!opened) return;
      try {
        const from = this.readHead(opened.fd, opened.ino, opened.size);
        const first = this.scan(opened.fd, from, opened.size, sent.length);
        if (first.length === 0) return; // nothing waits: everything sent was taken already
        const keys = sent.map(key);
        const sentSet = new Set(keys);
        const firstKeys = first.map((l) => { try { return key(JSON.parse(l.text)); } catch { return ""; } });
        // The sent events that are before the first waiting one were acked already: the run that matters starts at the first waiting key.
        const i0 = keys.indexOf(firstKeys[0]);
        let run = 0;
        if (i0 >= 0) while (run < first.length && i0 + run < keys.length && firstKeys[run] === keys[i0 + run]) run++;
        // Every sent event from the first waiting one on was in that run: the usual case, only the head moved.
        const accounted = i0 >= 0 && run === keys.length - i0;
        if (run > 0) {
          const upTo = first[run - 1].end;
          this.writeHead(opened.ino, upTo);
          const c = this.counted;
          if (c && c.ino === opened.ino && c.size === opened.size && c.head === from) this.counted = { ...c, head: upTo, count: Math.max(0, c.count - run) };
          if (opened.size - upTo === 0) { closeSync(opened.fd); opened.fd = -1; this.replaceLocked(Buffer.alloc(0)); return; }
        }
        if (accounted) return;
        // Some sent event is not in the run: it was acked already (nothing to do), or it lies further on in the waiting part. The waiting
        // part is searched and rewritten without it only when that is small enough to be cheap.
        const headNow = run > 0 ? first[run - 1].end : from;
        if (opened.size - headNow > SPARSE_MAX) return;
        const all = this.scan(opened.fd, headNow, opened.size, Number.MAX_SAFE_INTEGER);
        const rest = all.filter((l) => { try { return !sentSet.has(key(JSON.parse(l.text))); } catch { return false; } });
        if (rest.length === all.length) return; // none of them waits: nothing to remove
        closeSync(opened.fd); opened.fd = -1;
        this.replaceLocked(rest.length ? rest.map((l) => l.text).join("\n") + "\n" : "");
      } finally { if (opened.fd >= 0) closeSync(opened.fd); }
    });
  }
}
