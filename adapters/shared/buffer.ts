/**
 * Capture buffer (REQ-146): an append-only file in an owner-only folder, one per producer. Emitting
 * appends one line and never waits on the store. The file is bounded by `capture_buffer_size`; when
 * it is full the oldest captures are dropped and one capture-loss record states the machine, the
 * session, the sequence range and the count, each time. The loss is also written into the buffer as
 * a `risk` event so it reaches the store. Buffered events leave only when the store has taken them.
 */
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteOwnerOnly, ensureOwnerDir, withLock } from "./safe-fs.ts";

export type CaptureLoss = {
  machine_id: string; session_id: string; from_seq: number; to_seq: number; count_dropped: number; recorded_at: string;
};
export type BufferOptions = {
  limitBytes: number;
  machineId: string;
  lossEvent: (loss: CaptureLoss) => Record<string, any>;
  now?: () => string;
};

const key = (e: any) => `${e.producer_id}\u0000${e.producer_epoch}\u0000${e.seq}`;

export class CaptureBuffer {
  readonly path: string;
  readonly losses: CaptureLoss[] = [];
  constructor(private readonly dir: string, producer: string, private readonly o: BufferOptions) {
    ensureOwnerDir(dir);
    this.path = join(dir, `${producer.replace(/[^A-Za-z0-9._-]/g, "_")}.ndjson`);
  }

  private lines(): string[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8").split("\n").filter(Boolean);
  }

  append(event: Record<string, any>): void {
    // O_APPEND with mode 0600: concurrent short-lived processes each add whole lines.
    const fd = openSync(this.path, "a", 0o600);
    try { appendFileSync(fd, JSON.stringify(event) + "\n"); } finally { closeSync(fd); }
    if (statSync(this.path).size > this.o.limitBytes) this.compact();
  }

  private compact(): void {
    withLock(this.dir, () => {
      const lines = this.lines();
      let total = lines.reduce((n, l) => n + l.length + 1, 0);
      const keep: string[] = [];
      const dropped = new Map<string, number[]>();
      lines.forEach((l, i) => {
        let ev: any; try { ev = JSON.parse(l); } catch { return; }
        const last = i === lines.length - 1;
        if (total > this.o.limitBytes && !last && ev.name !== "capture.loss") {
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
    });
  }

  count(): number { return this.lines().length; }
  peek(n: number): Record<string, any>[] { return this.lines().slice(0, n).map((l) => JSON.parse(l)); }

  /** Removes exactly the events the store has taken, by identity. */
  ack(sent: Record<string, any>[]): void {
    const gone = new Set(sent.map(key));
    withLock(this.dir, () => {
      const rest = this.lines().filter((l) => { try { return !gone.has(key(JSON.parse(l))); } catch { return false; } });
      atomicWriteOwnerOnly(this.path, rest.length ? rest.join("\n") + "\n" : "");
    });
  }
}
