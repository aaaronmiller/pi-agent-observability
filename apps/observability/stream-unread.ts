/**
 * Bytes a stream has been given that its reader has not taken (review 7, finding 1; held row H-51, option b).
 *
 * What was measured on Bun 1.3.14 (a client in another process that connects and never reads): the runtime hands every byte it is given
 * to its own send buffer without limit. `desiredSize` of the stream controller stays at the high-water mark, a pull-based stream is
 * pulled again at once however full the socket is, a direct stream's `write` and `flush` return the same figures for a reading and a
 * paused client, and a pending-write promise never appears. Only `node:http` reports it (`writableLength`), which would mean moving the
 * whole server off `Bun.serve`. So the figure is read from the kernel instead: the server's side of each connection shows, in
 * `/proc/net/tcp`, the bytes in its send queue (sent and not yet acknowledged, or not yet sent). An empty queue means the reader's
 * kernel has everything handed over so far, and with it nothing is waiting in the runtime's buffer either (it would be written at once).
 *
 * The tracker therefore keeps, per stream: `handed`, the bytes given to the runtime, and `taken`, the value of `handed` as it stood one
 * sampling tick before the last time the send queue was seen empty (bytes given within the last tick may not have been written yet). `unread()` = handed - taken is an upper bound of what the reader has not taken: a reader that keeps
 * up sees its queue empty between events and the figure falls to zero; a reader that has stopped leaves the queue non-empty, `taken`
 * stays where it was, and the figure grows with every frame until the stream is closed at the cap.
 */
/** The unread cap actually used: never below the stream's window budget, whatever OBS_STREAM_UNREAD_BYTES says. */
export const unreadCap = (configured: number, queueBytes: number): number => Math.max(configured, queueBytes);

/** The bytes of one stream's reading are matched to its kernel row by the client's address AND port (and the server's port). */
export class UnreadTracker {
  private handed = 0;
  private taken = 0;
  private prevMark = 0;

  give(bytes: number): void { this.handed += bytes; }

  /**
   * Told once per sampling tick the stream's send queue length: a number, or null when the table could not be read or has no row for
   * the stream. Only an empty queue credits bytes, and only those given before the previous tick: a byte given in the same turn as
   * the reading may still be waiting in the runtime, and a reader that empties the kernel's queue at the instant of a reading cannot
   * hide what the runtime still holds, because the runtime moves it into the kernel within a tick and the queue is then not empty.
   * With no reading nothing is credited: the stream is bounded by what it has been given in total (the client reconnects with its
   * last event id and carries on), never left unbounded.
   */
  observe(sendQueueBytes: number | null): void {
    if (sendQueueBytes === 0) this.taken = this.prevMark;
    this.prevMark = this.handed;
  }

  /** Upper bound of the bytes not yet taken by the reader. */
  unread(): number { return this.handed - this.taken; }

  /** What `unread()` would be after `more` further bytes are given. */
  wouldBe(more: number): number { return this.handed - this.taken + more; }
}

/** States of a connection that can carry a stream's bytes: ESTABLISHED, FIN_WAIT1, FIN_WAIT2, CLOSE_WAIT, LAST_ACK, CLOSING. Not TIME_WAIT, SYN states or LISTEN. */
const LIVE_STATES = new Set(["01", "04", "05", "08", "09", "0B"]);

/**
 * Reads the send-queue length of every live connection to `localPort` from the text of /proc/net/tcp (or tcp6): a map from the
 * client's `ADDRESS:PORT` exactly as the kernel prints it (see `kernelKeys`) to the bytes in the server's send queue. Where two rows
 * share a key (the same client port to two local addresses) the larger queue is kept, so a row can only make a stream look fuller.
 */
export function sendQueues(procNetTcp: string, localPort: number): Map<string, number> {
  const out = new Map<string, number>();
  const want = localPort.toString(16).toUpperCase().padStart(4, "0");
  for (const line of procNetTcp.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5) continue;
    const [, local, remote, st, queues] = f;
    if (!local || !remote || !queues || !local.endsWith(":" + want)) continue;
    if (!LIVE_STATES.has(st.toUpperCase())) continue;
    const tx = parseInt(queues.split(":")[0], 16);
    if (!Number.isFinite(tx)) continue;
    const key = remote.toUpperCase();
    out.set(key, Math.max(out.get(key) ?? 0, tx));
  }
  return out;
}

/** Four bytes as the kernel prints a 32-bit word of an address: the bytes reversed, in hexadecimal. */
const word = (b: number[]) => b.slice().reverse().map((x) => x.toString(16).toUpperCase().padStart(2, "0")).join("");

function parseV4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const b = m.slice(1).map(Number);
  return b.every((x) => x <= 255) ? b : null;
}

function parseV6(raw: string): number[] | null {
  const s = raw.split("%")[0];
  const parts = s.split("::");
  if (parts.length > 2) return null;
  const toGroups = (t: string): number[] | null => {
    if (t === "") return [];
    const out: number[] = [];
    const items = t.split(":");
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const v4 = i === items.length - 1 ? parseV4(it) : null;
      if (v4) { out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]); continue; }
      if (!/^[0-9a-fA-F]{1,4}$/.test(it)) return null;
      out.push(parseInt(it, 16));
    }
    return out;
  };
  const head = toGroups(parts[0]);
  const tail = parts.length === 2 ? toGroups(parts[1]) : [];
  if (!head || !tail) return null;
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < (parts.length === 2 ? 1 : 0) || head.length + tail.length + fill !== 8) return null;
  const g = [...head, ...new Array(fill).fill(0), ...tail];
  return g.flatMap((x) => [x >> 8, x & 255]);
}

/**
 * The keys under which the kernel can show a client at `address`:`port`. An IPv4 client is one row in /proc/net/tcp, and on a dual-stack
 * listener also appears in tcp6 as an IPv4-mapped address; an IPv6 client is one row in tcp6. Returns an empty list for an address it
 * cannot read (the stream then has no reading and is bounded by what it has been given in total).
 */
export function kernelKeys(address: string, port: number): string[] {
  const p = port.toString(16).toUpperCase().padStart(4, "0");
  const v4 = parseV4(address.replace(/^::ffff:/i, ""));
  if (v4) return [`${word(v4)}:${p}`, `0000000000000000FFFF0000${word(v4)}:${p}`];
  const v6 = parseV6(address);
  if (!v6) return [];
  const words: number[][] = [0, 4, 8, 12].map((i) => v6.slice(i, i + 4));
  return [`${words.map(word).join("")}:${p}`];
}

/** One tick: reads the kernel table ONCE and tells every watched stream its own queue length. Returns how many milliseconds the read took. */
export async function sampleOnce(read: () => Promise<Map<string, number> | null>, watched: Iterable<{ keys: string[]; tracker: UnreadTracker }>, now: () => number = Date.now): Promise<number> {
  const t0 = now();
  const queues = await read();
  const took = now() - t0;
  for (const w of watched) {
    let q: number | null = null;
    if (queues) for (const k of w.keys) { const v = queues.get(k); if (v !== undefined) q = Math.max(q ?? 0, v); }
    w.tracker.observe(q);
  }
  return took;
}

/**
 * Delay before the next tick. The table covers every connection on the machine, so a read can be slow on a busy host; the delay then
 * grows (twenty times the last read, at most 5 s) so sampling never takes more than about 5 percent of the process. A longer tick only
 * delays credit, which can close a reader sooner, never later.
 */
export function nextDelayMs(baseMs: number, lastReadMs: number): number {
  return Math.min(5000, Math.max(baseMs, Math.ceil(lastReadMs * 20)));
}

/** Reads /proc/net/tcp and /proc/net/tcp6 without blocking the loop; null when neither can be read (not Linux, or no /proc). */
export async function readKernelQueues(localPort: number): Promise<Map<string, number> | null> {
  const { readFile } = await import("node:fs/promises");
  let out: Map<string, number> | null = null;
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try {
      const found = sendQueues(await readFile(f, "utf8"), localPort);
      out ??= new Map();
      for (const [k, v] of found) out.set(k, Math.max(out.get(k) ?? 0, v));
    } catch { /* no such table here */ }
  }
  return out;
}
