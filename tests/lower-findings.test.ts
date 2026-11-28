// Second review, finding 9: the lower findings. A working-folder file, the Origin scheme, a missing Host,
// session life and logout, a token on the command line, and a compressed request body.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { testEnv, freePort, until } from "./harness";
import { createAccess, originAllowed } from "../apps/observability/access";
import { createViewsServer } from "../apps/observability/views-server";
import { envFromFile } from "../adapters/shared/env-file";
import extension from "../extension/pi-observability";

const TOKEN = "lower-findings-token-1234567890";
const ROOT = join(import.meta.dir, "..");
let dir: string, proc: { kill(): void }, views: { stop(f?: boolean): void; port: number };
let eventsBase: string, viewsBase: string;
const roots: string[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-lower-"));
  const port = freePort();
  proc = Bun.spawn(["bun", "run", join(ROOT, "apps/observability/server.ts")], { cwd: ROOT, stdout: "ignore", stderr: "ignore", env: testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN }) });
  eventsBase = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${eventsBase}/health`)).ok);
  views = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: createViewsServer({ eventsUrl: eventsBase, loopbackOnly: true }).fetch }) as any;
  viewsBase = `http://127.0.0.1:${views.port}`;
}, 60000);
afterAll(() => { proc?.kill(); views?.stop(true); rmSync(dir, { recursive: true, force: true }); for (const r of roots) rmSync(r, { recursive: true, force: true }); });

/** A raw request with exactly the headers given (no Host unless given). */
function raw(base: string, method: string, path: string, headers: Record<string, string>, body = ""): Promise<{ status: number; text: string }> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const s = connect({ host: u.hostname, port: Number(u.port) });
    let buf = "";
    const done = () => { s.destroy(); resolve({ status: Number(/^HTTP\/1\.[01] (\d+)/.exec(buf)?.[1] ?? 0), text: buf }); };
    s.on("data", (d) => { buf += d.toString(); const end = buf.indexOf("\r\n\r\n"); if (end < 0) return; const len = Number(/content-length: (\d+)/i.exec(buf.slice(0, end))?.[1] ?? 0); if (buf.length - end - 4 >= len) done(); });
    s.on("close", done); s.on("error", reject);
    const h = { Connection: "close", "Content-Length": String(Buffer.byteLength(body)), ...headers };
    s.write(`${method} ${path} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${body}`);
  });
}

// ── a working-folder .env ──
test("a working-folder .env may set the intake name, pool and tags, and never the state folder, the disable switch or the capture settings", () => {
  const pairs = Object.fromEntries(envFromFile([
    "# comment", "OBS_POOL=team", "OBS_SERVER_URL='http://127.0.0.1:1'", "OBS_LOCAL_STATE=/elsewhere", "OBS_DISABLE=true", "OBS_PAYLOAD_CAPTURE=1",
    "OBS_CAPTURE_BUFFER_SIZE=1", "OBS_SEND_TIMEOUT_MS=1", "OBS_CIRCUIT_MS=1", "HOME=/x", "OBS_TAGS=a,b", "OBS_NAME=\"n\"",
  ].join("\n")));
  expect(pairs).toEqual({ OBS_POOL: "team", OBS_SERVER_URL: "http://127.0.0.1:1", OBS_TAGS: "a,b", OBS_NAME: "n" });
});

test("the extension applies that rule to the file it loads from the working folder", async () => {
  const d = mkdtempSync(join(tmpdir(), "obs-envfile-")); roots.push(d);
  const work = join(d, "work"); mkdirSync(work);
  await Bun.write(join(work, ".env"), "OBS_LOCAL_STATE=/elsewhere-not-allowed\nOBS_DISABLE=true\nOBS_POOL=from-file\n");
  const saved = { s: process.env.OBS_LOCAL_STATE, d: process.env.OBS_DISABLE, p: process.env.OBS_POOL, u: process.env.OBS_SERVER_URL };
  delete process.env.OBS_LOCAL_STATE; delete process.env.OBS_DISABLE; delete process.env.OBS_POOL;
  process.env.OBS_SERVER_URL = "http://127.0.0.1:9"; // nothing listens; nothing is sent anywhere real
  const handlers = new Map<string, (e: any, c: any) => any>();
  const pi: any = { registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {}, on: (n: string, h: any) => handlers.set(n, h), version: "1.0.0" };
  try {
    extension(pi);
    // the producer state needs a folder; point it at the scratch one only after the load, so the file's attempt is what is tested
    const ctx = { cwd: work, sessionManager: { getSessionId: () => "s-env", getSessionFile: () => undefined }, model: { provider: "p", id: "m" }, ui: { notify: () => {} } };
    process.env.OBS_LOCAL_STATE = join(d, "state");
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    expect(process.env.OBS_LOCAL_STATE).toBe(join(d, "state"));
    expect(process.env.OBS_DISABLE).toBeUndefined();
    expect(process.env.OBS_POOL).toBe("from-file");
    await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
  } finally {
    for (const [k, v] of [["OBS_LOCAL_STATE", saved.s], ["OBS_DISABLE", saved.d], ["OBS_POOL", saved.p], ["OBS_SERVER_URL", saved.u]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

// ── Origin scheme ──
test("an Origin with another scheme but the same host is refused", () => {
  const mk = (origin: string) => new Request("http://127.0.0.1:43190/x", { method: "POST", headers: { Host: "127.0.0.1:43190", Origin: origin } });
  expect(originAllowed(mk("http://127.0.0.1:43190"))).toBe(true);
  expect(originAllowed(mk("https://127.0.0.1:43190"))).toBe(false);
});

// ── a missing Host ──
for (const [name, get] of [["events server", () => eventsBase], ["views server", () => viewsBase]] as const) {
  test(`${name}: a request with no Host header gets 400, not 500`, async () => {
    const r = await raw(get(), "GET", "/health", {});
    expect(r.status).toBe(400);
  });
  test(`${name}: a compressed request body is refused with 415 and a clear message`, async () => {
    const r = await raw(get(), "POST", "/events", { Host: new URL(get()).host, Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "Content-Encoding": "gzip" }, "\x1f\x8b\x08\x00");
    expect(r.status).toBe(415);
    expect(r.text).toContain("content encoding");
  });
}

// ── session life and logout ──
test("a session cookie expires, a login names its life, and logout ends it at once", async () => {
  let now = 1_000_000;
  const a = createAccess({ token: TOKEN, sessionTtlMs: 60_000, now: () => now });
  const login = a.login(new Request("http://127.0.0.1/login", { method: "POST", headers: { Host: "127.0.0.1", Authorization: `Bearer ${TOKEN}` } }));
  const set = login.headers.get("set-cookie") ?? "";
  expect(set).toContain("Max-Age=60");
  const sid = /obs_session=([^;]+)/.exec(set)![1];
  const withCookie = () => new Request("http://127.0.0.1/x", { headers: { Host: "127.0.0.1", cookie: `obs_session=${sid}` } });
  expect(a.check(withCookie()).ok).toBe(true);
  now += 59_000; expect(a.check(withCookie()).ok).toBe(true);
  now += 2_000; expect(a.check(withCookie()).ok).toBe(false);

  now = 5_000_000;
  const l2 = a.login(new Request("http://127.0.0.1/login", { method: "POST", headers: { Host: "127.0.0.1", Authorization: `Bearer ${TOKEN}` } }));
  const sid2 = /obs_session=([^;]+)/.exec(l2.headers.get("set-cookie")!)![1];
  const req2 = () => new Request("http://127.0.0.1/x", { headers: { Host: "127.0.0.1", cookie: `obs_session=${sid2}` } });
  expect(a.check(req2()).ok).toBe(true);
  const out = a.logout(req2());
  expect(out.status).toBe(200);
  expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(a.check(req2()).ok).toBe(false);
});

test("the events server has a logout route that ends the session", async () => {
  const login = await fetch(`${eventsBase}/login`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } });
  expect(login.status).toBe(200);
  const cookie = /obs_session=[^;]+/.exec(login.headers.get("set-cookie") ?? "")![0];
  expect((await fetch(`${eventsBase}/login`, { headers: { cookie } })).status).toBe(200);
  const out = await fetch(`${eventsBase}/logout`, { method: "POST", headers: { cookie, Origin: eventsBase } });
  expect(out.status).toBe(200);
  expect((await fetch(`${eventsBase}/login`, { headers: { cookie } })).status).toBe(401);
}, 60_000);

// ── a token on the command line ──
test("a token given as --obs-token is used, but the user is warned that it is visible to other users, and the warning does not repeat it", async () => {
  const d = mkdtempSync(join(tmpdir(), "obs-flagtoken-")); roots.push(d);
  const secret = ["flag", "credential", "value", "1234567890"].join("-");
  const notes: string[] = [];
  const handlers = new Map<string, (e: any, c: any) => any>();
  const pi: any = { registerFlag: () => {}, getFlag: (n: string) => (n === "obs-token" ? secret : undefined), appendEntry: () => {}, on: (n: string, h: any) => handlers.set(n, h), version: "1.0.0" };
  const saved = { s: process.env.OBS_LOCAL_STATE, u: process.env.OBS_SERVER_URL };
  process.env.OBS_LOCAL_STATE = join(d, "state"); process.env.OBS_SERVER_URL = "http://127.0.0.1:9";
  try {
    extension(pi);
    const ctx = { cwd: join(d, "work"), sessionManager: { getSessionId: () => "s-flag", getSessionFile: () => undefined }, model: { provider: "p", id: "m" }, ui: { notify: (m: string) => notes.push(String(m)) } };
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
  } finally {
    for (const [k, v] of [["OBS_LOCAL_STATE", saved.s], ["OBS_SERVER_URL", saved.u]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  const warn = notes.find((n) => n.includes("--obs-token"));
  expect(warn, JSON.stringify(notes)).toBeDefined();
  expect(warn).toContain("OBS_AUTH_TOKEN");
  for (const n of notes) expect(n).not.toContain(secret);
});
