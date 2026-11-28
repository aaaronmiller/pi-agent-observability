/**
 * Limits on what one request may cost: a byte limit enforced while the body streams (a declared length
 * and a chunked body are both checked), a deadline for the whole body, and caps on requests in flight in
 * total and per client. Refusals carry a fixed message and never echo the request.
 */
export const FIXED_MESSAGE: Record<number, string> = { 408: "request timed out", 413: "request too large", 415: "content encoding is not supported: send the body uncompressed", 503: "server busy" };

export class LimitError extends Error {
  constructor(readonly status: 408 | 413 | 415 | 503) { super(FIXED_MESSAGE[status]); }
}

export type Limits = { maxBytes: number; bodyDeadlineMs: number; maxInFlight: number; maxInFlightPerClient: number };

export function limitsFromEnv(env: Record<string, string | undefined>, maxBytes: number): Limits {
  const n = (v: string | undefined, d: number) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : d; };
  return {
    maxBytes: n(env.OBS_MAX_BODY_BYTES, maxBytes),
    bodyDeadlineMs: n(env.OBS_BODY_DEADLINE_MS, 15_000),
    maxInFlight: n(env.OBS_MAX_IN_FLIGHT, 64),
    maxInFlightPerClient: n(env.OBS_MAX_IN_FLIGHT_PER_CLIENT, 16),
  };
}

/** Reads a request body, refusing at once when the declared length is over the limit and as soon as the streamed bytes pass it. */
export async function readBodyLimited(req: Request, limits: Pick<Limits, "maxBytes" | "bodyDeadlineMs">): Promise<Uint8Array> {
  const enc = (req.headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (enc !== "" && enc !== "identity") throw new LimitError(415); // a compressed body could expand past the byte limit; it is refused, not unpacked
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > limits.maxBytes) throw new LimitError(413);
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; reader.cancel().catch(() => {}); }, limits.bodyDeadlineMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) throw new LimitError(408);
      if (done) break;
      total += value.byteLength;
      if (total > limits.maxBytes) { reader.cancel().catch(() => {}); throw new LimitError(413); }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof LimitError) throw e;
    throw new LimitError(timedOut ? 408 : 413);
  } finally { clearTimeout(timer); }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

/** Caps on requests being served at once, in total and for one client address. enter returns a release function, or null when over a cap. */
export function createGate(limits: Pick<Limits, "maxInFlight" | "maxInFlightPerClient">) {
  let total = 0;
  const perClient = new Map<string, number>();
  return {
    enter(client: string): (() => void) | null {
      const c = perClient.get(client) ?? 0;
      if (total >= limits.maxInFlight || c >= limits.maxInFlightPerClient) return null;
      total++; perClient.set(client, c + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true; total--;
        const left = (perClient.get(client) ?? 1) - 1;
        if (left <= 0) perClient.delete(client); else perClient.set(client, left);
      };
    },
  };
}

export function limitResponse(status: 408 | 413 | 415 | 503): Response {
  return new Response(JSON.stringify({ error: FIXED_MESSAGE[status] }), { status, headers: { "content-type": "application/json", "x-content-type-options": "nosniff", connection: "close" } });
}
