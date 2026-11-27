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

/** Same-origin only: an Origin header, when present, names the same host and port as Host. */
export function originAllowed(req: Request): boolean {
  const origin = req.headers.get("origin");
  const m = req.method.toUpperCase();
  if (!origin) {
    // A write that relies on the session cookie alone and names no origin could be a forged one: refused.
    // A write that carries its own bearer header cannot be forged by a page, so it is served.
    if (m === "GET" || m === "HEAD" || m === "OPTIONS") return true;
    const cookieOnly = /(?:^|;\s*)obs_session=/.test(req.headers.get("cookie") ?? "") && !/^Bearer /.test(req.headers.get("authorization") ?? "");
    return !cookieOnly;
  }
  try { return new URL(origin).host === (req.headers.get("host") ?? ""); } catch { return false; }
}

/** When bound to loopback, the Host header must be a loopback name (a rebinding name is refused). */
export function hostAllowed(req: Request, loopbackOnly: boolean): boolean {
  if (!loopbackOnly) return true;
  return LOOPBACK_HOSTS.has((req.headers.get("host") ?? "").replace(/:\d+$/, ""));
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function createAccess(o: { token: string | null; loopbackOnly?: boolean; readOnlyTokens?: string[] }) {
  const sessions = new Set<string>();
  // A read-only credential may read and never write; one shorter than the minimum is ignored.
  const readOnly = (o.readOnlyTokens ?? []).filter((t) => t.length >= MIN_TOKEN_LENGTH && t !== o.token);
  const level = (req: Request): "full" | "read" | null => {
    const b = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
    if (b && o.token && safeEqual(b, o.token)) return "full";
    if (b && readOnly.some((t) => safeEqual(b, t))) return "read";
    const c = /(?:^|;\s*)obs_session=([A-Za-z0-9_-]+)/.exec(req.headers.get("cookie") ?? "")?.[1] ?? null;
    return c && sessions.has(c) ? "full" : null;
  };
  const bearer = (req: Request) => /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
  const cookie = (req: Request) => /(?:^|;\s*)obs_session=([A-Za-z0-9_-]+)/.exec(req.headers.get("cookie") ?? "")?.[1] ?? null;
  return {
    /** Header or session cookie. A token in the address is never looked at. */
    check(req: Request): { ok: boolean } {
      if (!o.token) return { ok: false };
      return { ok: level(req) !== null };
    },
    /** Writes need the full credential; a read-only one is refused at the intake. */
    checkWrite(req: Request): { ok: true } | { ok: false; reason: "read_only" | "unauthorized" } {
      const l = o.token ? level(req) : null;
      return l === "full" ? { ok: true } : { ok: false, reason: l === "read" ? "read_only" : "unauthorized" };
    },
    login(req: Request): Response {
      const b = bearer(req);
      if (!o.token || !b || !safeEqual(b, o.token)) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json" } });
      if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.values().next().value as string);
      const sid = randomBytes(24).toString("base64url");
      sessions.add(sid);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json", "set-cookie": `obs_session=${sid}; HttpOnly; SameSite=Strict; Path=/` } });
    },
    originOk(req: Request): boolean { return originAllowed(req); },
    hostOk(req: Request): boolean { return hostAllowed(req, !!o.loopbackOnly); },
    /** A preflight is answered with no allowed origin: only same-origin requests are served. */
    preflight(): Response { return new Response(null, { status: 204 }); },
    banner(i: { host: string; port: number; storePath: string }): string {
      return `\n  events service\n  UI:    http://${i.host}:${i.port}/   (sign in with the access token; it is never put in an address)\n  Store: ${i.storePath}\n`;
    },
  };
}
