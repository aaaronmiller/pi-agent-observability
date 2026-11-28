/**
 * Producer identity that survives short-lived processes (research.md, plan proposal one).
 * Per producer: an epoch that rises by one at each start, and a next sequence number that is
 * written to disk before the event it numbers is buffered, so a crash never reuses a number.
 * The sequence continues across starts; only the epoch tells one start from another.
 */
import { join } from "node:path";
import { atomicWriteOwnerOnly, ensureOwnerDir, readOwnerFile, withLock } from "./safe-fs";

type Row = { producer_epoch: number; next_seq: number };
type Doc = { producers: Record<string, Row> };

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
    try { doc = JSON.parse(text); } catch { throw new Error("producer state file is damaged"); }
    const p = (doc as Doc)?.producers;
    if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("producer state file is damaged");
    for (const r of Object.values(p)) {
      if (!Number.isSafeInteger(r?.producer_epoch) || !Number.isSafeInteger(r?.next_seq) || r.next_seq < 0) throw new Error("producer state file is damaged");
    }
    return doc as Doc;
  }

  private update<T>(id: string, f: (row: Row) => T): T {
    if (!NAME.test(id)) throw new Error("producer name must be plain text");
    ensureOwnerDir(this.dir);
    return withLock(this.dir, () => {
      const doc = this.load();
      const row = doc.producers[id] ?? { producer_epoch: 0, next_seq: 0 };
      const out = f(row);
      doc.producers[id] = row;
      atomicWriteOwnerOnly(this.file, JSON.stringify(doc));
      return out;
    });
  }

  /** A new start: the epoch rises by one. Returns the new epoch. */
  start(id: string): number {
    return this.update(id, (r) => ++r.producer_epoch);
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
