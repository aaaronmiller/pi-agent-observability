/**
 * Access control for the events service (REQ-025, REQ-026): the token travels only in a request
 * header or in a session cookie set by a login request; it is never read from an address, printed
 * or logged. A wider bind than loopback needs a token the operator configured. Cross-origin
 * requests are refused and the Host header must be a loopback name when bound to loopback.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

/** The Host values a loopback bind answers to. Every server and every bind uses this one list. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);
export const MIN_TOKEN_LENGTH = 16;
const MAX_SESSIONS = 100;

/** An address as bound, with brackets and case removed: `[::1]` and `::1` are the same address. */
export function normalizeAddress(address: string): string {
  const t = address.trim().toLowerCase();
  return t.startsWith("[") && t.endsWith("]") ? t.slice(1, -1) : t;
}
export function isLoopbackAddress(address: string): boolean {
  const n = normalizeAddress(address);
  return n === "127.0.0.1" || n === "localhost" || n === "::1";
}

export type BindCheck = { ok: true; loopback: boolean } | { ok: false; reason: string };

/**
 * The one decision for a bind: whether it may start, and whether the Host header is checked against the loopback names.
 * A token, when there is one, is at least MIN_TOKEN_LENGTH long on every bind; a bind wider than loopback needs a token
 * the operator configured (a generated one does not count).
 */
export function bindPolicy(address: string, token: string | null | undefined, opts: { generated?: boolean } = {}): BindCheck {
  const loopback = isLoopbackAddress(address);
  if (token && token.length < MIN_TOKEN_LENGTH) return { ok: false, reason: `an access token of at least ${MIN_TOKEN_LENGTH} characters is needed (the one given is shorter), on every bind` };
  if (loopback) return { ok: true, loopback };
  if (opts.generated || !token) return { ok: false, reason: `a bind to ${address} needs an access token that the operator configured; a generated token does not count` };
  return { ok: true, loopback };
}
export const checkBind = bindPolicy;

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
  try {
    const o = new URL(origin);
    // Scheme, host and port must all match the request's own.
    return o.protocol === new URL(req.url).protocol && o.host === (req.headers.get("host") ?? "");
  } catch { return false; }
}

/** When bound to loopback, the Host header must be a loopback name (a rebinding name is refused). */
export function hostAllowed(req: Request, loopbackOnly: boolean): boolean {
  if (!loopbackOnly) return true;
  const host = req.headers.get("host");
  if (!host) return false; // no Host header: refused
  return LOOPBACK_HOSTS.has(host.toLowerCase().replace(/:\d+$/, ""));
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export function createAccess(o: { token: string | null; loopbackOnly?: boolean; readOnlyTokens?: string[]; sessionTtlMs?: number; now?: () => number }) {
  const now = o.now ?? (() => Date.now());
  const ttl = o.sessionTtlMs && o.sessionTtlMs > 0 ? o.sessionTtlMs : SESSION_TTL_MS;
  const sessions = new Map<string, number>(); // session id to the time it ends
  const live = (sid: string | null): boolean => {
    if (!sid) return false;
    const end = sessions.get(sid);
    if (end === undefined) return false;
    if (now() >= end) { sessions.delete(sid); return false; }
    return true;
  };
  // A read-only credential may read and never write; one shorter than the minimum is ignored.
  const readOnly = (o.readOnlyTokens ?? []).filter((t) => t.length >= MIN_TOKEN_LENGTH && t !== o.token);
  const level = (req: Request): "full" | "read" | null => {
    const b = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
    if (b && o.token && safeEqual(b, o.token)) return "full";
    if (b && readOnly.some((t) => safeEqual(b, t))) return "read";
    const c = /(?:^|;\s*)obs_session=([A-Za-z0-9_-]+)/.exec(req.headers.get("cookie") ?? "")?.[1] ?? null;
    return live(c) ? "full" : null;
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
      for (const [k, end] of sessions) if (now() >= end) sessions.delete(k);
      if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
      const sid = randomBytes(24).toString("base64url");
      sessions.set(sid, now() + ttl);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json", "set-cookie": `obs_session=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(ttl / 1000)}` } });
    },
    /** Ends the session the request carries, and tells the browser to drop the cookie. */
    logout(req: Request): Response {
      const sid = cookie(req);
      if (sid) sessions.delete(sid);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json", "set-cookie": "obs_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" } });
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
