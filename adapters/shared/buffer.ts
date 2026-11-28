/**
 * Capture buffer (REQ-146): an append-only file in an owner-only folder, one per producer. Emitting
 * appends one line and never waits on the store. The file is bounded by `capture_buffer_size`; when
 * it is full the oldest captures are dropped and one capture-loss record states the machine, the
 * session, the sequence range and the count, each time. The loss is also written into the buffer as
 * a `risk` event so it reaches the store. Buffered events leave only when the store has taken them.
 *
 * Taking events out does not rewrite the file: a small head record next to it names the file (its inode) and the byte
 * offset up to which the store has taken events. A reader starts at the offset; the consumed prefix is dropped when the
 * file is next rewritten (a compaction, or when nothing is left). The head record is written in place with no
 * fsync, and it is only ever behind the truth: a crash after a send and before the head moves leaves the events in the
 * buffer, so they are sent again (the store drops a repeat) and never lost. A head that does not belong to the file
 * (another inode after a rewrite, a torn or damaged record, an offset past the end or not at a line start) counts as zero.
 */
import { closeSync, readSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteOwnerOnly, ensureOwnerDir, openOwnerAppend, openOwnerRead, readAt, readOwnerFile, withLock, writeOwnerInPlace } from "./safe-fs.ts";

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
const TRIM_MIN = 4 * 1024 * 1024;

type Line = { text: string; end: number };
type Counted = { ino: number; size: number; head: number; count: number };

const pad = (n: number) => String(n).padStart(20, "0");
const check = (ino: number, off: number) => String(((off % 4294967291) * 2654435761 + ino) % 4294967291).padStart(10, "0");

export class CaptureBuffer {
  readonly path: string;
  readonly losses: CaptureLoss[] = [];
  private readonly headPath: string;
  private counted: Counted | null = null;
  constructor(private readonly dir: string, producer: string, private readonly o: BufferOptions) {
    ensureOwnerDir(dir);
    this.path = join(dir, `${producer.replace(/[^A-Za-z0-9._-]/g, "_")}.ndjson`);
    this.headPath = `${this.path}.head`;
  }

  /** The buffer's lock is held for every append, compaction and removal, so no process rewrites the file under another. */
  private locked<T>(f: () => T): T { return withLock(this.dir, f, 15_000); }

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
   */
  appendWith(build: () => Record<string, any>): Record<string, any> {
    return this.locked(() => {
      const event = build();
      const { fd, size, ino } = openOwnerAppend(this.path);
      try {
        let torn = false;
        if (size > 0) { const one = Buffer.alloc(1); readSync(fd, one, 0, 1, size - 1); torn = one[0] !== 0x0a; }
        const line = (torn ? "\n" : "") + JSON.stringify(event) + "\n";
        writeSync(fd, line);
        const c = this.counted;
        if (c && c.ino === ino && c.size === size) this.counted = { ...c, size: size + Buffer.byteLength(line) , count: c.count + 1 };
        if (size + Buffer.byteLength(line) > this.o.limitBytes) this.compactLocked();
      } finally { closeSync(fd); }
      return event;
    });
  }

  /** Rewrites the file from `bytes` (the unconsumed part, possibly with captures dropped) and points the head at the start of the new file. */
  private replaceLocked(bytes: Buffer | string): void {
    atomicWriteOwnerOnly(this.path, bytes);
    this.counted = null;
    this.writeHead(statSync(this.path).ino, 0);
  }

  private compactLocked(): void {
    const opened = openOwnerRead(this.path);
    if (!opened) return;
    let text: string;
    let from = 0;
    try {
      from = this.readHead(opened.fd, opened.ino, opened.size);
      text = readAt(opened.fd, from, opened.size - from).toString("utf8");
    } finally { closeSync(opened.fd); }
    const lines = text.split("\n").filter((l) => { if (!l) return false; try { JSON.parse(l); return true; } catch { return false; } });
    // Compacting down to the limit itself would put the next emit over it again, and every emit would rewrite the whole file. Dropping to
    // three quarters of the limit makes the rewrite happen once per quarter of the limit's worth of emits.
    const target = Math.floor(this.o.limitBytes * COMPACT_TO);
    let total = lines.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
    const keep: string[] = [];
    const dropped = new Map<string, number[]>();
    lines.forEach((l, i) => {
      let ev: any; try { ev = JSON.parse(l); } catch { return; }
      const last = i === lines.length - 1;
      if (total > target && !last && ev.name !== "capture.loss") {
        total -= Buffer.byteLength(l) + 1;
        const k = String(ev.session_id ?? "");
        dropped.set(k, [...(dropped.get(k) ?? []), ev.seq]);
      } else keep.push(l);
    });
    if (dropped.size === 0 && from === 0 && keep.length === lines.length && text.length === lines.reduce((n, l) => n + l.length + 1, 0)) return; // nothing to drop and nothing to tidy
    const at = (this.o.now ?? (() => new Date().toISOString()))();
    for (const [session, seqs] of dropped) {
      const loss: CaptureLoss = { machine_id: this.o.machineId, session_id: session, from_seq: Math.min(...seqs), to_seq: Math.max(...seqs), count_dropped: seqs.length, recorded_at: at };
      this.losses.push(loss);
      // One loss event per session waits in the buffer: a later loss is folded into it, so losses cannot fill the buffer.
      const idx = keep.findIndex((l) => { try { const e = JSON.parse(l); return e.name === "capture.loss" && String(e.session_id ?? "") === session; } catch { return false; } });
      if (idx >= 0) {
        const old = JSON.parse(keep[idx]);
        old.payload = { ...old.payload, from_seq: Math.min(old.payload.from_seq, loss.from_seq), to_seq: Math.max(old.payload.to_seq, loss.to_seq), count_dropped: old.payload.count_dropped + loss.count_dropped, recorded_at: loss.recorded_at };
        keep[idx] = JSON.stringify(old);
      } else keep.push(JSON.stringify(this.o.lossEvent(loss)));
    }
    this.replaceLocked(keep.length ? keep.join("\n") + "\n" : "");
  }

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
   * Removes exactly the events the store has taken, by identity. When they are the first waiting records (the usual case) only the head
   * record moves; otherwise the waiting records are rewritten without them.
   */
  ack(sent: Record<string, any>[]): void {
    if (sent.length === 0) return;
    this.locked(() => {
      const opened = openOwnerRead(this.path);
      if (!opened) return;
      let from = 0, remaining = 0;
      try {
        from = this.readHead(opened.fd, opened.ino, opened.size);
        const first = this.scan(opened.fd, from, opened.size, sent.length);
        const prefix = first.length === sent.length && first.every((l, i) => { try { return key(JSON.parse(l.text)) === key(sent[i]); } catch { return false; } });
        if (prefix) {
          const upTo = first[first.length - 1].end;
          this.writeHead(opened.ino, upTo);
          const c = this.counted;
          if (c && c.ino === opened.ino && c.size === opened.size && c.head === from) this.counted = { ...c, head: upTo, count: Math.max(0, c.count - sent.length) };
          remaining = opened.size - upTo;
          if (remaining === 0 || (upTo >= TRIM_MIN && upTo >= remaining)) {
            const rest = remaining === 0 ? Buffer.alloc(0) : readAt(opened.fd, upTo, remaining);
            closeSync(opened.fd); opened.fd = -1;
            this.replaceLocked(rest);
          }
          return;
        }
        // Not the first waiting records: rewrite what waits, without the events taken.
        const gone = new Set(sent.map(key));
        const all = this.scan(opened.fd, from, opened.size, Number.MAX_SAFE_INTEGER);
        const rest = all.filter((l) => { try { return !gone.has(key(JSON.parse(l.text))); } catch { return false; } }).map((l) => l.text);
        closeSync(opened.fd); opened.fd = -1;
        this.replaceLocked(rest.length ? rest.join("\n") + "\n" : "");
      } finally { if (opened.fd >= 0) closeSync(opened.fd); }
    });
  }
}
