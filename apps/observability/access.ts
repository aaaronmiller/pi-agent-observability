/**
 * Access control for the events service (REQ-025, REQ-026): the token travels only in a request
 * header or in a session cookie set by a login request; it is never read from an address, printed
 * or logged. A wider bind than loopback needs a token the operator configured. Cross-origin
 * requests are refused and the Host header must be a loopback name when bound to loopback.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "localhost", "[::1]"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MIN_TOKEN_LENGTH = 16;
const MAX_SESSIONS = 100;

export type BindCheck = { ok: true } | { ok: false; reason: string };

export function checkBind(address: string, token: string | null | undefined, opts: { generated?: boolean } = {}): BindCheck {
  if (LOOPBACK_ADDRESSES.has(address)) return { ok: true };
  if (opts.generated || !token) return { ok: false, reason: `a bind to ${address} needs an access token that the operator configured; a generated token does not count` };
  if (token.length < MIN_TOKEN_LENGTH) return { ok: false, reason: `a bind to ${address} needs an access token of at least ${MIN_TOKEN_LENGTH} characters` };
  return { ok: true };
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function createAccess(o: { token: string | null; loopbackOnly?: boolean }) {
  const sessions = new Set<string>();
  const bearer = (req: Request) => /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
  const cookie = (req: Request) => /(?:^|;\s*)obs_session=([A-Za-z0-9_-]+)/.exec(req.headers.get("cookie") ?? "")?.[1] ?? null;
  return {
    /** Header or session cookie. A token in the address is never looked at. */
    check(req: Request): { ok: boolean } {
      if (!o.token) return { ok: false };
      const b = bearer(req);
      if (b && safeEqual(b, o.token)) return { ok: true };
      const c = cookie(req);
      return { ok: !!c && sessions.has(c) };
    },
    login(req: Request): Response {
      const b = bearer(req);
      if (!o.token || !b || !safeEqual(b, o.token)) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json" } });
      if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.values().next().value as string);
      const sid = randomBytes(24).toString("base64url");
      sessions.add(sid);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json", "set-cookie": `obs_session=${sid}; HttpOnly; SameSite=Strict; Path=/` } });
    },
    originOk(req: Request): boolean {
      const origin = req.headers.get("origin");
      if (!origin) return true;
      try { return new URL(origin).host === (req.headers.get("host") ?? ""); } catch { return false; }
    },
    hostOk(req: Request): boolean {
      if (!o.loopbackOnly) return true;
      return LOOPBACK_HOSTS.has((req.headers.get("host") ?? "").replace(/:\d+$/, ""));
    },
    /** A preflight is answered with no allowed origin: only same-origin requests are served. */
    preflight(): Response { return new Response(null, { status: 204 }); },
    banner(i: { host: string; port: number; storePath: string }): string {
      return `\n  events service\n  UI:    http://${i.host}:${i.port}/   (sign in with the access token; it is never put in an address)\n  Store: ${i.storePath}\n`;
    },
  };
}
