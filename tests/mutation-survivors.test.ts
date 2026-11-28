// Second review, finding 10: each test here exists because a small change to the code it covers once survived the whole suite.
// The comment above each says what change it kills.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { testEnv, freePort, until } from "./harness";
import { createAccess } from "../apps/observability/access";
import { createGate } from "../apps/observability/limits";
import { createViewsServer, SECURITY_HEADERS } from "../apps/observability/views-server";
import { withLock } from "../adapters/shared/safe-fs";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { WatchdogRunner } from "../apps/observability/watchdog/runner";
import { agentRules } from "../apps/observability/watchdog/rules";
import { ENVELOPE_VERSION } from "../shared/envelope";

const TOKEN = "mutation-token-1234567890abcd";
const ROOT = join(import.meta.dir, "..");
const roots: string[] = [];
let dir: string, proc: { kill(): void }, eventsBase: string;
let upstream: { stop(f?: boolean): void; port: number }, hits: { method: string; path: string }[] = [];
let views: { stop(f?: boolean): void; port: number }, viewsBase: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-mut-")); roots.push(dir);
  const port = freePort();
  proc = Bun.spawn(["bun", "run", join(ROOT, "apps/observability/server.ts")], { cwd: ROOT, stdout: "ignore", stderr: "ignore", env: testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_MAX_BODY_BYTES: "50000" }) });
  eventsBase = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${eventsBase}/health`)).ok);
  upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => { hits.push({ method: req.method, path: new URL(req.url).pathname }); return new Response("{}", { status: 200 }); } }) as any;
  views = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: createViewsServer({ eventsUrl: `http://127.0.0.1:${upstream.port}`, loopbackOnly: true, limits: { maxBytes: 1000 } }).fetch }) as any;
  viewsBase = `http://127.0.0.1:${views.port}`;
}, 60000);
afterAll(() => { proc?.kill(); upstream?.stop(true); views?.stop(true); for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function raw(base: string, method: string, path: string, headers: Record<string, string>, body = "", chunked = false): Promise<{ status: number; head: string; text: string }> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const s = connect({ host: u.hostname, port: Number(u.port) });
    let buf = "";
    const done = () => { s.destroy(); resolve({ status: Number(/^HTTP\/1\.[01] (\d+)/.exec(buf)?.[1] ?? 0), head: buf.split("\r\n\r\n")[0], text: buf }); };
    s.on("data", (d) => { buf += d.toString(); const end = buf.indexOf("\r\n\r\n"); if (end < 0) return; const len = Number(/content-length: (\d+)/i.exec(buf.slice(0, end))?.[1] ?? 0); if (buf.length - end - 4 >= len) done(); });
    s.on("close", done); s.on("error", () => done());
    const h: Record<string, string> = { Host: u.host, Connection: "close", ...headers };
    if (chunked) h["Transfer-Encoding"] = "chunked"; else h["Content-Length"] = String(Buffer.byteLength(body));
    const payload = chunked ? body.match(/.{1,4000}/gs)!.map((c) => `${c.length.toString(16)}\r\n${c}\r\n`).join("") + "0\r\n\r\n" : body;
    s.write(`${method} ${path} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${payload}`);
  });
}

// kills: the views Host check removed or applied only to some routes
test("views: a foreign Host is refused for a static file and for a write, and nothing reaches the events part", async () => {
  hits = [];
  for (const [m, p] of [["GET", "/"], ["GET", "/dom.js"], ["POST", "/events"], ["GET", "/sessions"]] as const) {
    const r = await raw(viewsBase, m, p, { Host: "rebind.example", Authorization: `Bearer ${TOKEN}` }, m === "POST" ? "[]" : "");
    expect(r.status, `${m} ${p}`).toBe(403);
  }
  expect(hits).toEqual([]);
});

// kills: the views Origin check removed or reduced to the Host
test("views: a foreign Origin on a write or a read is refused and nothing reaches the events part", async () => {
  hits = [];
  const h = { Origin: "http://evil.example", Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
  expect((await raw(viewsBase, "POST", "/events", h, "[]")).status).toBe(403);
  expect((await raw(viewsBase, "POST", "/sessions/x/resume", h, "{}")).status).toBe(403);
  expect((await raw(viewsBase, "GET", "/", { Origin: "http://evil.example" })).status).toBe(403);
  expect(hits).toEqual([]);
});

// kills: security headers dropped from refusals and errors (they were set only on the success path)
test("views: every refusal and error answer carries the content security policy and nosniff", async () => {
  const answers = [
    await raw(viewsBase, "GET", "/", { Host: "rebind.example" }),                                                   // 403 host
    await raw(viewsBase, "POST", "/events", { Origin: "http://evil.example" }, "[]"),                               // 403 origin
    await raw(viewsBase, "POST", "/events", { "Content-Type": "application/json" }, "x".repeat(5000)),             // 413 too large
    await raw(viewsBase, "GET", "/nothing.js", {}),                                                                 // 404
  ];
  expect(answers.map((a) => a.status)).toEqual([403, 403, 413, 404]);
  for (const a of answers) {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) expect(a.head.toLowerCase(), a.head).toContain(`${k}: ${v}`.toLowerCase());
  }
});

// kills: the security headers left off the busy answer (the gate's refusal)
test("views: the busy answer carries the content security policy and nosniff too", async () => {
  let release!: () => void;
  const gateOpen = new Promise<void>((r) => { release = r; });
  const slow = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async () => { await gateOpen; return new Response("{}"); } });
  try {
    const v = createViewsServer({ eventsUrl: `http://127.0.0.1:${slow.port}`, loopbackOnly: true, limits: { maxInFlight: 1, maxInFlightPerClient: 1 } });
    const req = () => new Request("http://127.0.0.1/sessions", { headers: { Host: "127.0.0.1" } });
    const first = v.fetch(req());
    await Bun.sleep(100);
    const busy = await v.fetch(req());
    expect(busy.status).toBe(503);
    for (const [k, val] of Object.entries(SECURITY_HEADERS)) expect(busy.headers.get(k)).toBe(val);
    release();
    expect((await first).status).toBe(200);
  } finally { release(); slow.stop(true); }
}, 60_000);

// kills: the static file confinement test removed or turned into a prefix check that a sibling folder passes
test("views: a path that climbs out of the public folder is never served", async () => {
  for (const p of ["/..%2fserver.ts", "/%2e%2e/server.ts", "/..%2f..%2fpackage.json", "/%2e%2e%2f%2e%2e%2fpackage.json", "/..%2fpublic-secret/x.json", "/..%5cserver.ts"]) {
    const r = await raw(viewsBase, "GET", p, {});
    expect(r.text, p).not.toContain("createViewsServer");
    expect(r.text, p).not.toContain('"name"');
    expect([404, 400, 403]).toContain(r.status);
  }
});

// kills: the byte limit enforced only on a declared length, or counted after the whole body is read
test("a chunked body over the limit, with no declared length, is refused with 413 by both servers", async () => {
  const big = "x".repeat(6000);
  const v = await raw(viewsBase, "POST", "/events", { "Content-Type": "application/json" }, big, true);
  expect(v.status).toBe(413);
  const e = await raw(eventsBase, "POST", "/events", { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, JSON.stringify([{ filler: "y".repeat(300_000) }]), true);
  expect(e.status).toBe(413);
});

// kills: the total in-flight cap compared with > instead of >=, or dropped
test("the gate refuses at exactly the total cap, whichever clients ask, and frees a place on release", () => {
  const g = createGate({ maxInFlight: 3, maxInFlightPerClient: 10 });
  const r = [g.enter("a"), g.enter("b"), g.enter("c")];
  expect(r.every((x) => x !== null)).toBe(true);
  expect(g.enter("d")).toBeNull();
  r[0]!();
  const again = g.enter("d");
  expect(again).not.toBeNull();
  expect(g.enter("e")).toBeNull();
  r[0]!(); // a second release of the same place frees nothing more
  expect(g.enter("e")).toBeNull();
});
test("the gate refuses at exactly the per-client cap", () => {
  const g = createGate({ maxInFlight: 10, maxInFlightPerClient: 2 });
  expect(g.enter("a")).not.toBeNull(); expect(g.enter("a")).not.toBeNull();
  expect(g.enter("a")).toBeNull();
  expect(g.enter("b")).not.toBeNull();
});

// kills: timingSafeEqual reduced to a length comparison
test("a credential of the right length but wrong content is refused, for the full, read-only and login paths", () => {
  const other = TOKEN.replace(/.$/, TOKEN.endsWith("d") ? "e" : "d");
  const ro = "read-only-token-1234567890abcd";
  const roWrong = ro.replace(/.$/, "x");
  expect(other.length).toBe(TOKEN.length);
  const a = createAccess({ token: TOKEN, readOnlyTokens: [ro] });
  const req = (b: string) => new Request("http://127.0.0.1/x", { headers: { Host: "127.0.0.1", Authorization: `Bearer ${b}` } });
  expect(a.check(req(other)).ok).toBe(false);
  expect(a.check(req(roWrong)).ok).toBe(false);
  expect(a.check(req(TOKEN)).ok).toBe(true);
  expect(a.check(req(ro)).ok).toBe(true);
  expect(a.checkWrite(req(other)).ok).toBe(false);
  expect(a.login(new Request("http://127.0.0.1/login", { method: "POST", headers: { Host: "127.0.0.1", Authorization: `Bearer ${other}` } })).status).toBe(401);
});

// kills: the session cap removed, or the newest session evicted instead of the oldest
test("at most 100 sessions are held, the oldest going first", () => {
  const a = createAccess({ token: TOKEN });
  const sid = () => /obs_session=([^;]+)/.exec(a.login(new Request("http://127.0.0.1/login", { method: "POST", headers: { Host: "127.0.0.1", Authorization: `Bearer ${TOKEN}` } })).headers.get("set-cookie")!)![1];
  const ids = Array.from({ length: 150 }, () => sid());
  const ok = (s: string) => a.check(new Request("http://127.0.0.1/x", { headers: { Host: "127.0.0.1", cookie: `obs_session=${s}` } })).ok;
  expect(ids.filter(ok).length).toBe(100);
  expect(ids.slice(0, 50).some(ok)).toBe(false);
  expect(ids.slice(50).every(ok)).toBe(true);
});

// kills: key-shaped text in a refusal kept as it came (the refused source, both refusal branches)
test("a key-shaped source in a refused event is scrubbed from the answer, the refusal rows and the event that records it", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-mutred-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  const secret = ["s", "k", "-", "abcdefghijklmnopqrstuvwx1234"].join("");
  const bad = { envelope_version: ENVELOPE_VERSION, source: `harness-${secret}` }; // invalid: no producer
  const unlisted = { envelope_version: ENVELOPE_VERSION, producer_id: "p", producer_epoch: 1, seq: 1, source: `other-${secret}`, machine_id: "m", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: {} };
  const a = ingestBatch(s, [bad, unlisted], { sources: [{ source: "harness-a" } as any] });
  expect(a.refused).toHaveLength(2);
  const everything = JSON.stringify([a, s.refusals(), s.allEvents()]);
  expect(everything).not.toContain(secret);
  s.close();
});

// kills: the 60-second default heartbeat changed
test("a headless session that names no heartbeat is silent at 60 seconds plus half the alert time, not before", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-mutwd-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  const T0 = Date.parse("2026-11-27T10:00:00.000Z");
  const e = (name: string, at: number, payload: Record<string, unknown> = {}) => ({ envelope_version: ENVELOPE_VERSION, producer_id: "p", producer_epoch: 1, seq: at === T0 ? 1 : 2, source: "harness-a", machine_id: "m", occurred_at: new Date(at).toISOString(), kind: "discovery", name, payload, session_id: "s1" });
  ingestBatch(s, [e("session.start", T0, { session_class: "headless" })], { now: () => new Date(T0).toISOString() });
  let now = T0 + 99_999; // 60 + 40 seconds, less one millisecond
  const w = new WatchdogRunner(s, agentRules({ alertTimeSeconds: 80 }), () => now);
  w.tick();
  expect(s.alerts()).toHaveLength(0);
  now = T0 + 100_000;
  w.tick();
  expect(s.alerts().map((x) => x.rule)).toEqual(["agent_silent"]);
  s.close();
});

// kills: the start-time comparison removed (a reused process number taken for the holder)
test("a lock whose owner names a live process number but another start time is taken at once; the same start time is waited for", () => {
  const stat = readFileSync("/proc/self/stat", "utf8");
  const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const make = (startField: string) => {
    const d = mkdtempSync(join(tmpdir(), "obs-mutlock-")); roots.push(d);
    mkdirSync(join(d, ".lock")); writeFileSync(join(d, ".lock", "owner"), `${process.pid} ${startField} some-token\n`);
    return d;
  };
  const t = Date.now();
  expect(withLock(make(String(Number(start) + 12345)), () => "ok", 3000)).toBe("ok");
  expect(Date.now() - t).toBeLessThan(500);
  expect(() => withLock(make(start), () => "never", 300)).toThrow("state lock busy");
});

// kills: the offset clamp removed or the offset ignored
test("the session list honours an offset and treats a negative one as none", async () => {
  const post = (n: number) => fetch(`${eventsBase}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([{ event_id: `off-${n}`, type: "custom", session_id: `s-off-${n}`, seq: n, ts: `2026-11-27T10:00:0${n}.000Z`, cwd: "", pool: "default", tags: [], payload: {} }]) });
  for (const n of [1, 2, 3]) expect((await post(n)).status).toBe(200);
  const list = async (q: string) => ((await (await fetch(`${eventsBase}/sessions?${q}`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as any).sessions.map((x: any) => x.session_id ?? x.id);
  const all = await list("limit=50");
  expect(all.length).toBeGreaterThanOrEqual(3);
  expect(await list("limit=50&offset=1")).toEqual(all.slice(1));
  expect(await list("limit=50&offset=-5")).toEqual(all);
  expect(await list(`limit=50&offset=${all.length}`)).toEqual([]);
}, 60_000);

// kills: the legacy sequence check removed or loosened to accept a missing, fractional, text or unsafe sequence
test("a legacy event with a missing, fractional, text, null or unsafe sequence is refused; zero and a whole number are kept", async () => {
  const ev = (id: string, seq: unknown) => ({ event_id: id, type: "custom", session_id: "s-seq", ts: "2026-11-27T10:00:00.000Z", cwd: "", pool: "default", tags: [], payload: {}, ...(seq === undefined ? {} : { seq }) });
  const send = async (list: any[]) => (await (await fetch(`${eventsBase}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(list) })).json()) as any;
  const bad = await send([ev("q-missing", undefined), ev("q-frac", 1.5), ev("q-text", "3"), ev("q-null", null), ev("q-big", 2 ** 60), ev("q-nan", "NaN")]);
  expect(bad.accepted ?? bad.ingested ?? 0).toBe(0);
  expect((bad.rejected ?? []).length).toBe(6);
  const good = await send([ev("q-zero", 0), ev("q-five", 5)]);
  expect((good.rejected ?? []).length).toBe(0);
}, 60_000);

// kills: the quote, apostrophe or backtick entries removed from the escape table
test("every character that can break out of text or an attribute is escaped by the html tag", () => {
  const win: any = {};
  new Function("window", "document", "Element", "DOMParser", readFileSync(join(ROOT, "apps/observability/public/dom.js"), "utf8"))(win, { addEventListener() {} }, class {}, class {});
  const { html } = win.OBSDOM;
  const cases: [string, string][] = [["&", "&amp;"], ["<", "&lt;"], [">", "&gt;"], ['"', "&quot;"], ["'", "&#39;"], ["`", "&#96;"]];
  for (const [ch, want] of cases) expect(html`${ch}`.s, ch).toBe(want);
  expect(html`<a title="${'x" onmouseover="y'}" data-q='${"x' onmouseover='y"}'>`.s).toBe('<a title="x&quot; onmouseover=&quot;y" data-q=\'x&#39; onmouseover=&#39;y\'>');
});
