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
 * The tracker therefore keeps, per stream: `handed`, the bytes given to the runtime, and `taken`, the value of `handed` the last time
 * the send queue was seen empty. `unread()` = handed - taken is an upper bound of what the reader has not taken: a reader that keeps
 * up sees its queue empty between events and the figure falls to zero; a reader that has stopped leaves the queue non-empty, `taken`
 * stays where it was, and the figure grows with every frame until the stream is closed at the cap.
 */
export class UnreadTracker {
  private handed = 0;
  private taken = 0;
  /** True once the kernel table has been read for this stream at least once, so the figure means something. */
  private observed = false;

  give(bytes: number): void { this.handed += bytes; }

  /** Told the stream's send queue length at one sampling instant; null when the table could not be read or has no row for it. */
  observe(sendQueueBytes: number | null): void {
    if (sendQueueBytes === null) return;
    this.observed = true;
    if (sendQueueBytes === 0) this.taken = this.handed;
  }

  /** Upper bound of the bytes not yet taken by the reader; 0 when the kernel table cannot be read here (then only the window budget bounds the stream). */
  unread(): number { return this.observed ? this.handed - this.taken : 0; }

  /** What `unread()` would be after `more` further bytes are given. */
  wouldBe(more: number): number { return this.observed ? this.handed - this.taken + more : 0; }
}

/**
 * Reads the send-queue length of every connection to `localPort` from the text of /proc/net/tcp (or tcp6): a map from the client's
 * port to the bytes in the server's send queue. Rows of the other ports and the header line are ignored. The columns are
 * `sl local_address rem_address st tx_queue:rx_queue ...`, addresses as HEX:HEXPORT, numbers in hexadecimal.
 */
export function sendQueues(procNetTcp: string, localPort: number): Map<number, number> {
  const out = new Map<number, number>();
  const want = localPort.toString(16).toUpperCase().padStart(4, "0");
  for (const line of procNetTcp.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5) continue;
    const local = f[1], remote = f[2], queues = f[4];
    if (!local || !remote || !queues) continue;
    if (!local.endsWith(":" + want)) continue;
    const clientPort = parseInt(remote.slice(remote.lastIndexOf(":") + 1), 16);
    const tx = parseInt(queues.split(":")[0], 16);
    if (Number.isFinite(clientPort) && Number.isFinite(tx)) out.set(clientPort, tx);
  }
  return out;
}
