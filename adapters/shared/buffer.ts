/**
 * Capture buffer (REQ-146): an append-only file in an owner-only folder, one per producer. Emitting
 * appends one line and never waits on the store. The file is bounded by `capture_buffer_size`; when
 * it is full the oldest captures are dropped and one capture-loss record states the machine, the
 * session, the sequence range and the count, each time. The loss is also written into the buffer as
 * a `risk` event so it reaches the store. Buffered events leave only when the store has taken them.
 */
import { closeSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteOwnerOnly, ensureOwnerDir, openOwnerAppend, readOwnerFile, withLock } from "./safe-fs.ts";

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

export class CaptureBuffer {
  readonly path: string;
  readonly losses: CaptureLoss[] = [];
  constructor(private readonly dir: string, producer: string, private readonly o: BufferOptions) {
    ensureOwnerDir(dir);
    this.path = join(dir, `${producer.replace(/[^A-Za-z0-9._-]/g, "_")}.ndjson`);
  }

  /** Whole, parseable lines only: a torn record left by a crash is skipped. */
  private lines(): string[] {
    const text = readOwnerFile(this.path);
    if (text === null) return [];
    return text.split("\n").filter((l) => { if (!l) return false; try { JSON.parse(l); return true; } catch { return false; } });
  }

  /** The buffer's lock is held for every append, compaction and removal, so no process rewrites the file under another. */
  private locked<T>(f: () => T): T { return withLock(this.dir, f, 15_000); }

  append(event: Record<string, any>): void { this.appendWith(() => event); }

  /**
   * Builds the record (so its sequence number is taken) and appends it under one lock: the file order is
   * the sequence order across processes. The record is written in one call to a no-follow, owner-only,
   * append-mode file; a torn last record from a crash is closed with a newline first, so it cannot join the next.
   */
  appendWith(build: () => Record<string, any>): Record<string, any> {
    return this.locked(() => {
      const event = build();
      const { fd, size } = openOwnerAppend(this.path);
      try {
        let torn = false;
        if (size > 0) { const one = Buffer.alloc(1); readSync(fd, one, 0, 1, size - 1); torn = one[0] !== 0x0a; }
        const line = (torn ? "\n" : "") + JSON.stringify(event) + "\n";
        writeSync(fd, line);
        if (size + line.length > this.o.limitBytes) this.compactLocked();
      } finally { closeSync(fd); }
      return event;
    });
  }

  private compactLocked(): void {
    {
      const lines = this.lines();
      // Compacting down to the limit itself would put the next emit over it again, and every emit would rewrite the whole file. Dropping to
      // three quarters of the limit makes the rewrite happen once per quarter of the limit's worth of emits.
      const target = Math.floor(this.o.limitBytes * COMPACT_TO);
      let total = lines.reduce((n, l) => n + l.length + 1, 0);
      const keep: string[] = [];
      const dropped = new Map<string, number[]>();
      lines.forEach((l, i) => {
        let ev: any; try { ev = JSON.parse(l); } catch { return; }
        const last = i === lines.length - 1;
        if (total > target && !last && ev.name !== "capture.loss") {
          total -= l.length + 1;
          const k = String(ev.session_id ?? "");
          dropped.set(k, [...(dropped.get(k) ?? []), ev.seq]);
        } else keep.push(l);
      });
      if (dropped.size === 0) return;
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
      atomicWriteOwnerOnly(this.path, keep.join("\n") + "\n");
    }
  }

  count(): number { return this.locked(() => this.lines().length); }
  /** The first n whole records, parsing no more lines than that. */
  peek(n: number): Record<string, any>[] {
    return this.locked(() => {
      const text = readOwnerFile(this.path);
      if (text === null) return [];
      const out: Record<string, any>[] = [];
      let from = 0;
      while (out.length < n && from < text.length) {
        let to = text.indexOf("\n", from);
        if (to < 0) to = text.length;
        const line = text.slice(from, to);
        from = to + 1;
        if (!line) continue;
        try { out.push(JSON.parse(line)); } catch { /* a torn record is skipped */ }
      }
      return out;
    });
  }

  /** Removes exactly the events the store has taken, by identity. */
  ack(sent: Record<string, any>[]): void {
    const gone = new Set(sent.map(key));
    this.locked(() => {
      const rest = this.lines().filter((l) => { try { return !gone.has(key(JSON.parse(l))); } catch { return false; } });
      atomicWriteOwnerOnly(this.path, rest.length ? rest.join("\n") + "\n" : "");
    });
  }
}
