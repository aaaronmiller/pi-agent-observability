/**
 * Limits on what one request may cost: a byte limit enforced while the body streams (a declared length
 * and a chunked body are both checked), a deadline for the whole body, and caps on requests in flight in
 * total and per client. Refusals carry a fixed message and never echo the request.
 */
export const FIXED_MESSAGE: Record<number, string> = { 408: "request timed out", 413: "request too large", 415: "content encoding is not supported: send the body uncompressed", 503: "server busy" };

export class LimitError extends Error {
  constructor(readonly status: 408 | 413 | 415 | 503) { super(FIXED_MESSAGE[status]); }
}

export type Limits = { maxBytes: number; bodyDeadlineMs: number; bodyIdleMs: number; maxInFlight: number; maxInFlightPerClient: number; maxInFlightAuthenticated?: number };

export function limitsFromEnv(env: Record<string, string | undefined>, maxBytes: number): Limits {
  const n = (v: string | undefined, d: number) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : d; };
  return {
    maxBytes: n(env.OBS_MAX_BODY_BYTES, maxBytes),
    bodyDeadlineMs: n(env.OBS_BODY_DEADLINE_MS, 15_000),
    bodyIdleMs: n(env.OBS_BODY_IDLE_MS, 5_000),
    maxInFlight: n(env.OBS_MAX_IN_FLIGHT, 64),
    maxInFlightPerClient: n(env.OBS_MAX_IN_FLIGHT_PER_CLIENT, 16),
    maxInFlightAuthenticated: n(env.OBS_MAX_IN_FLIGHT_AUTHENTICATED, 48),
  };
}

/** Reads a request body, refusing at once when the declared length is over the limit and as soon as the streamed bytes pass it. */
export async function readBodyLimited(req: Request, limits: Pick<Limits, "maxBytes" | "bodyDeadlineMs"> & { bodyIdleMs?: number }): Promise<Uint8Array> {
  const enc = (req.headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (enc !== "" && enc !== "identity") throw new LimitError(415); // a compressed body could expand past the byte limit; it is refused, not unpacked
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > limits.maxBytes) throw new LimitError(413);
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  const cut = () => { timedOut = true; reader.cancel().catch(() => {}); };
  const timer = setTimeout(cut, limits.bodyDeadlineMs);
  // A body that sends nothing for a while is cut off well before the whole-body deadline, so a trickle cannot hold a slot for all of it.
  let idle: ReturnType<typeof setTimeout> | undefined;
  const armIdle = () => { if (limits.bodyIdleMs) { if (idle) clearTimeout(idle); idle = setTimeout(cut, limits.bodyIdleMs); } };
  armIdle();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) throw new LimitError(408);
      if (done) break;
      armIdle();
      total += value.byteLength;
      if (total > limits.maxBytes) { reader.cancel().catch(() => {}); throw new LimitError(413); }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof LimitError) throw e;
    throw new LimitError(timedOut ? 408 : 413);
  } finally { clearTimeout(timer); if (idle) clearTimeout(idle); }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

/**
 * Caps on requests being served at once: in total, for one client address, and (review 4, finding 9) a separate cap for requests that
 * carry a valid credential. On the loopback every local adapter shares one address, so a cap of 16 per address was a cap on all of them
 * together, and sixteen requests that carry no credential could shut the adapters out. Now an unauthenticated request counts against the
 * address cap (16) and an authenticated one against its own larger cap (48 by default), while the total (64) still bounds both: the
 * authenticated cap and the address cap fit inside it, so neither kind can use the other's room. enter returns a release function, or null when over a cap.
 */
export function createGate(limits: Pick<Limits, "maxInFlight" | "maxInFlightPerClient"> & { maxInFlightAuthenticated?: number }) {
  let total = 0;
  const perClient = new Map<string, number>();
  const authCap = limits.maxInFlightAuthenticated ?? limits.maxInFlightPerClient;
  return {
    enter(client: string, authenticated = false): (() => void) | null {
      const key = authenticated ? `a:${client}` : client;
      const cap = authenticated ? authCap : limits.maxInFlightPerClient;
      const c = perClient.get(key) ?? 0;
      if (total >= limits.maxInFlight || c >= cap) return null;
      total++; perClient.set(key, c + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true; total--;
        const left = (perClient.get(key) ?? 1) - 1;
        if (left <= 0) perClient.delete(key); else perClient.set(key, left);
      };
    },
  };
}

export function limitResponse(status: 408 | 413 | 415 | 503): Response {
  return new Response(JSON.stringify({ error: FIXED_MESSAGE[status] }), { status, headers: { "content-type": "application/json", "x-content-type-options": "nosniff", connection: "close" } });
}

/**
 * A request whose address cannot be read (a Host value that is not a host, a port out of range) or whose path holds an encoded NUL
 * is the sender's fault: it is answered 400 before anything else looks at it, never a server fault.
 */
export function malformedRequest(req: Request): boolean {
  let u: URL;
  try { u = new URL(req.url); } catch { return true; }
  return /%00/i.test(u.pathname);
}

/** True for the unauthenticated liveness check, which is answered even when every request slot is taken. */
export function isHealthCheck(req: Request): boolean {
  if (req.method.toUpperCase() !== "GET") return false;
  try { return new URL(req.url).pathname === "/health"; } catch { return false; }
}
