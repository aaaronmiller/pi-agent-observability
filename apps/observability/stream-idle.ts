/**
 * Finds a stream reader that has stopped reading (review 4, finding 9). The runtime keeps what it has been given for a stream in a
 * queue until the connection takes it. A reader that is alive and reading keeps that queue empty again within moments; one that has
 * paused leaves it holding the frames, and a few small heartbeats never fill it to the point where the stream is closed for lag, so
 * the stream, its slot and its memory would be held for ever. The tracker is told, at each heartbeat, how many bytes are waiting and
 * the time; it says the reader is idle when bytes have been waiting without a break for the whole idle limit. An empty queue at any
 * observation re-arms it: the limit counts from the last time the queue was seen empty, not from when the stream opened.
 */
export const DEFAULT_STREAM_IDLE_MS = 120_000;

export class IdleTracker {
  private waitingSince: number | null = null;
  constructor(private readonly limitMs: number = DEFAULT_STREAM_IDLE_MS) {}

  /** True when the queue has held bytes for at least the limit, without ever being empty in between. */
  observe(queuedBytes: number, nowMs: number): boolean {
    if (queuedBytes <= 0) { this.waitingSince = null; return false; }
    if (this.waitingSince === null) { this.waitingSince = nowMs; return false; }
    return nowMs - this.waitingSince >= this.limitMs;
  }
}
