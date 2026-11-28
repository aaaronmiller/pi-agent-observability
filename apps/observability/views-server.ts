/**
 * The views part as its own process (REQ-022, research R-01). It serves the screen from public/ and passes every
 * other request through to the events part, which keeps all access checks: this process holds no token, stores no
 * event and adds no access of its own. With the events part stopped, a request answers 503 unavailable, never an empty list.
 *
 * Run: OBS_EVENTS_URL=http://127.0.0.1:43190 OBS_VIEWS_PORT=43191 bun run apps/observability/views-server.ts
 */
import { join, resolve, sep } from "node:path";
import { bindPolicy, hostAllowed, isLoopbackAddress, originAllowed } from "./access.js";
import { createGate, LimitError, limitResponse, limitsFromEnv, malformedRequest, readBodyLimited, type Limits } from "./limits.js";
import { MAX_REQUEST_BYTES } from "../../shared/types.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
};
const PUBLIC = resolve(import.meta.dir, "public");
// Host and Origin go through as the browser sent them, so the events part judges the same pair the views part did.
/** Sent on every response: no inline script anywhere, no content-type guessing. */
export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
};
function secure(r: Response): Response {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) r.headers.set(k, v);
  return r;
}
const PASS_HEADERS = ["authorization", "cookie", "content-type", "accept", "last-event-id", "origin", "host"];

function staticFile(pathname: string): Response {
  let rel: string;
  try { rel = decodeURIComponent(pathname).replace(/^\/+/, "") || "index.html"; } catch { return new Response("not found", { status: 404 }); }
  if (rel === "index.html" || /\.(js|css|svg|png|ico|json)$/.test(rel)) {
    const full = resolve(PUBLIC, rel);
    if (full !== PUBLIC && !full.startsWith(PUBLIC + sep)) return new Response("not found", { status: 404 });
    const ext = full.slice(full.lastIndexOf("."));
    return new Response(Bun.file(full), { headers: { "content-type": MIME[ext] ?? "application/octet-stream" } });
  }
  return new Response("not found", { status: 404 });
}

export function createViewsServer(o: { eventsUrl: string; loopbackOnly?: boolean; limits?: Partial<Limits> }) {
  const limits: Limits = { ...limitsFromEnv(process.env, MAX_REQUEST_BYTES), ...o.limits };
  const gate = createGate(limits);
  const loopbackOnly = o.loopbackOnly ?? true;
  const events = o.eventsUrl.replace(/\/+$/, "");
  return {
    async fetch(req: Request, server?: { requestIP(r: Request): { address: string } | null }): Promise<Response> {
      if (malformedRequest(req)) return secure(new Response(JSON.stringify({ error: "bad request" }), { status: 400, headers: { "content-type": "application/json" } }));
      const release = gate.enter(server?.requestIP(req)?.address ?? "unknown");
      if (!release) return secure(limitResponse(503));
      try { return secure(await handle(req)); } catch (e) { return secure(e instanceof LimitError ? limitResponse(e.status) : new Response("{}", { status: 500 })); } finally { release(); }
    },
  };
  async function handle(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const refuse = (why: string) => new Response(JSON.stringify({ error: why }), { status: 403, headers: { "content-type": "application/json" } });
      if (!req.headers.get("host")) return new Response(JSON.stringify({ error: "a Host header is required" }), { status: 400, headers: { "content-type": "application/json" } });
      if (!hostAllowed(req, loopbackOnly)) return refuse("host not allowed");
      if (!originAllowed(req)) return refuse("cross-origin requests are refused");
      if (req.method === "GET" && (url.pathname === "/" || /\.[a-z]+$/.test(url.pathname))) {
        const f = staticFile(url.pathname);
        if (f.status === 200 && !(await Bun.file(join(PUBLIC, url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname))).exists())) return new Response("not found", { status: 404 });
        return f;
      }
      const headers = new Headers();
      for (const h of PASS_HEADERS) { const v = req.headers.get(h); if (v) headers.set(h, v); }
      // The body is read under the byte limit and the deadline before anything is forwarded; a refusal here is its own answer, not "unavailable".
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBodyLimited(req, limits);
      try {
        const up = await fetch(events + url.pathname + url.search, { method: req.method, headers, body, redirect: "manual" });
        const out = new Headers(up.headers);
        out.delete("content-encoding"); out.delete("content-length");
        return new Response(up.body, { status: up.status, headers: out });
      } catch {
        return new Response(JSON.stringify({ state: "unavailable", reason: "the events part cannot be reached" }), { status: 503, headers: { "content-type": "application/json" } });
      }
  }
}

if (import.meta.main) {
  const port = parseInt(process.env.OBS_VIEWS_PORT ?? "43191", 10);
  const host = process.env.OBS_VIEWS_HOST ?? "127.0.0.1";
  const events = process.env.OBS_EVENTS_URL ?? "http://127.0.0.1:43190";
  // The same bind policy as the events part. The views part holds no token of its own; a configured one only has to exist and be long enough.
  const bind = bindPolicy(host, process.env.OBS_AUTH_TOKEN || null);
  if (!bind.ok) { console.error(`  refusing to start: ${bind.reason}`); process.exit(1); }
  Bun.serve({ port, hostname: host, fetch: createViewsServer({ eventsUrl: events, loopbackOnly: isLoopbackAddress(host) }).fetch, idleTimeout: 60 });
  console.log(`  views part on http://${host}:${port}/  (events part at ${events})`);
}
