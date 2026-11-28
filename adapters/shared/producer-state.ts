/**
 * Producer identity that survives short-lived processes (research.md, plan proposal one).
 * Per producer: an epoch chosen at each start, and a next sequence number kept on disk.
 *
 * Review 4, finding 6: the epoch is a random nonce per process start (the time in milliseconds times 4096, plus 12 random bits), not a
 * saved counter that rises by one. A producers.json that was deleted, damaged or rolled back can then never make a new start reuse a
 * (producer, epoch, sequence) triple that an older start used: the epoch no longer depends on the file, and it still rises with time, so
 * a later start sorts after an earlier one. The sequence file is written without fsync (a lost write only repeats numbers under a
 * different epoch), so a start and a block reservation cost no disk flush on the hook path. A damaged file is set aside and
 * replaced, never a reason to stop capturing.
 */
import { randomInt } from "node:crypto";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteOwnerOnly, ensureOwnerDir, readOwnerFile, withLock } from "./safe-fs";

type Row = { producer_epoch: number; next_seq: number };
type Doc = { producers: Record<string, Row> };

let lastEpoch = 0;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class ProducerState {
  private readonly file: string;
  constructor(readonly dir: string) {
    this.file = join(dir, "producers.json");
  }

  private load(): Doc {
    const text = readOwnerFile(this.file);
    if (text === null) return { producers: {} };
    let doc: unknown;
    try { doc = JSON.parse(text); } catch { return this.repair(); }
    const p = (doc as Doc)?.producers;
    if (!p || typeof p !== "object" || Array.isArray(p)) return this.repair();
    for (const r of Object.values(p)) {
      if (!Number.isSafeInteger(r?.producer_epoch) || !Number.isSafeInteger(r?.next_seq) || r.next_seq < 0) return this.repair();
    }
    return doc as Doc;
  }

  /** A damaged file is set aside (kept for inspection) and capture starts from an empty one: epochs are nonces, so no number can be reused. */
  private repair(): Doc {
    try { renameSync(this.file, `${this.file}.damaged-${Date.now()}`); } catch { /* it is replaced by the next write anyway */ }
    return { producers: {} };
  }

  private update<T>(id: string, f: (row: Row) => T): T {
    if (!NAME.test(id)) throw new Error("producer name must be plain text");
    ensureOwnerDir(this.dir);
    return withLock(this.dir, () => {
      const doc = this.load();
      const row = doc.producers[id] ?? { producer_epoch: 0, next_seq: 0 };
      const out = f(row);
      doc.producers[id] = row;
      atomicWriteOwnerOnly(this.file, JSON.stringify(doc), false);
      return out;
    });
  }

  /** A new start: a fresh epoch nonce, later than every earlier start's and than any epoch the file holds. Checks the folder and the file; writes nothing. */
  start(id: string): number {
    if (!NAME.test(id)) throw new Error("producer name must be plain text");
    ensureOwnerDir(this.dir);   // the folder is made and checked (a link is refused) and the file is checked, as every other call does ...
    this.load();                // ... so a state that cannot be used is still reported as degraded, not hidden by an epoch that needs no file
    // Strictly later than any earlier start of this process; across processes the 12 random bits keep two starts in one millisecond apart
    // (and a reused number would also need the same sequence number, which the saved counter prevents unless the file was lost).
    const e = Math.max(Date.now() * 4096 + randomInt(4096), lastEpoch + 1);
    lastEpoch = e;
    return e;
  }

  /** Reserve the next sequence number. It is on disk before this returns. */
  next(id: string): number {
    return this.reserve(id, 1);
  }

  /**
   * Reserve `count` sequence numbers at once and return the first. The saved counter is past the whole block before this
   * returns, so no number of it is ever handed out again, by this process or another; a process that ends with part of its block
   * unused leaves those numbers unused (a later start continues after the block).
   */
  reserve(id: string, count: number): number {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("a block holds at least one number");
    return this.update(id, (r) => { const first = r.next_seq; r.next_seq += count; return first; });
  }

  /** The number the next call to next() would return; reads only. */
  peekNext(id: string): number {
    return this.load().producers[id]?.next_seq ?? 0;
  }

  epoch(id: string): number {
    return this.load().producers[id]?.producer_epoch ?? 0;
  }
}

/** The producer state of this machine: the local state folder from the environment, else the setting default. */
export function defaultProducerState(env: Record<string, string | undefined> = process.env): ProducerState {
  const base = env.OBS_LOCAL_STATE || join(env.XDG_STATE_HOME || join(env.HOME || ".", ".local", "state"), "observability-events");
  return new ProducerState(base);
}

/** A producer name made of plain characters, from any label. */
export function producerName(label: string): string {
  const s = label.replace(/[^A-Za-z0-9._:-]/g, "-").replace(/^[^A-Za-z0-9]+/, "");
  return s.slice(0, 128) || "producer";
}

/**
 * One start of one producer: raises the epoch, then hands out sequence numbers.
 * If the state cannot be read or written, numbers come from the clock so the session is never blocked,
 * and `degraded` says so; such numbers cannot be checked for gaps. Every call tries the state again, and once it
 * answers the epoch rises and real numbers resume.
 */
export const SEQ_BLOCK = 64;

export class SeqSource {
  epoch: number;
  degraded = false;
  private fallback = Date.now() * 1000;
  // The numbers of the block this start holds: `at` is the next to hand out, `end` the first past the block. Taking one reads no file.
  private at = 0;
  private end = 0;
  constructor(readonly producerId: string, private readonly state: ProducerState = defaultProducerState(), private readonly block: number = SEQ_BLOCK) {
    let e = 0;
    try { e = state.start(producerId); } catch { this.degraded = true; }
    this.epoch = e;
  }
  next(): number {
    try {
      if (this.at < this.end) return this.at++;
      if (this.degraded) { this.epoch = this.state.start(this.producerId); this.degraded = false; this.at = this.end = 0; } // the state is back: a new epoch, so clock numbers and real ones never share one
      const first = this.state.reserve(this.producerId, this.block);
      this.at = first + 1; this.end = first + this.block;
      return first;
    } catch { this.degraded = true; }
    return this.fallback++;
  }
}
