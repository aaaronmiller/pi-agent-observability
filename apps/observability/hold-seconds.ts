/**
 * How long a stream closed for not keeping up is held: its slot is kept, and its socket may sit idle (the runtime's per-request idle
 * timer is set to the same figure) before the server drops it. Stated bounds: a client that reads again within this time gets every
 * queued byte (up to a whole budget) and the closing frame; a socket that never reads is ended by the server within about this time.
 *
 * Reading the setting (decided and tested in tests/stream-hold-parse.test.ts):
 *  - absent, empty, not a number, zero, negative, Infinity or a value too big to be a number (1e400): the default, 10 s;
 *  - a finite value above 255: 255, the most the runtime accepts for a per-request idle time (a longer one is refused, and a timer
 *    past about 24 days fires at once, giving the slot back at once);
 *  - a fraction is rounded up (0.5 gives 1, 1.2 gives 2), so it is never below 1 s and never turns the idle timer off;
 *  - 1 stays 1, 255 stays 255; a hexadecimal value such as 0x10 is read as the number it is (16), as Number() does.
 * The default is 10 s: a whole 4 MB budget is more than the kernel socket buffer holds, so the rest of it, and the closing frame,
 * wait inside the server for the client; 3 s cut such a client off mid-frame in half of the runs.
 */
export const DEFAULT_CLOSED_HOLD_S = 10;
export const MAX_CLOSED_HOLD_S = 255;

export function closedHoldSeconds(raw: string | undefined): number {
  const x = Number(raw);
  return !Number.isFinite(x) || x <= 0 ? DEFAULT_CLOSED_HOLD_S : Math.min(MAX_CLOSED_HOLD_S, Math.max(1, Math.ceil(x)));
}
