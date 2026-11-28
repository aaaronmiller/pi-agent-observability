// Review 3, finding 8: a malformed Host or an encoded NUL in a path is a bad request (400), /health is served while slow bodies hold the
// request slots, a body that goes quiet is cut off soon, and the start-up banner does not print an absolute path.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { testEnv, freePort, until } from "./harness";
import { createViewsServer } from "../apps/observability/views-server";

const TOKEN = "review3-low-token-1234567890";
let dir: string, proc: ReturnType<typeof Bun.spawn>, port: number, events: string;
let views: { stop(f?: boolean): void; port: number };
let banner = "";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-low3-"));
  port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_BODY_IDLE_MS: "1000", OBS_MAX_IN_FLIGHT_AUTHENTICATED: "16" });
  proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "pipe", stderr: "ignore", env });
  events = `http://127.0.0.1:${port}`;
  (async () => { const dec = new TextDecoder(); for await (const c of proc.stdout as any) banner += dec.decode(c); })();
  await until(async () => (await fetch(`${events}/health`)).ok);
  views = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: createViewsServer({ eventsUrl: events }).fetch }) as any;
}, 30000);
afterAll(() => { proc?.kill(); views?.stop(true); rmSync(dir, { recursive: true, force: true }); });

/** One raw request; the first line of the answer. */
const raw = (p: number, line: string, host: string) => new Promise<string>((res) => {
  const s = connect({ host: "127.0.0.1", port: p });
  let b = "";
  s.on("data", (d) => { b += d; if (b.includes("\r\n\r\n")) { s.destroy(); res(b.split("\r\n")[0]); } });
  s.on("close", () => res(b.split("\r\n")[0] || "closed"));
  s.on("error", () => res("error"));
  s.write(`${line} HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`);
  setTimeout(() => { s.destroy(); res("timeout"); }, 4000);
});

for (const which of ["events server", "views server"]) {
  const portOf = () => (which === "events server" ? port : views.port);
  test(`${which}: malformed Host values are a bad request, not a server fault`, async () => {
    for (const host of ["[", "a b", "127.0.0.1:99999", "::", "[::1", "127.0.0.1:%", "ex ample.test"]) {
      expect(await raw(portOf(), "GET /health", host), host).toBe("HTTP/1.1 400 Bad Request");
      expect(await raw(portOf(), "GET /sessions", host), host).toBe("HTTP/1.1 400 Bad Request");
    }
  });
  test(`${which}: an encoded NUL in the path is a bad request`, async () => {
    for (const path of ["/%00.js", "/sessions/%00/events", "/sessions/a%00b/stats", "/read/%00", "/%00"]) {
      expect(await raw(portOf(), `GET ${path}`, `127.0.0.1:${portOf()}`), path).toBe("HTTP/1.1 400 Bad Request");
    }
  });
}

function slowBodies(n: number): Socket[] {
  return Array.from({ length: n }, () => {
    const s = connect({ host: "127.0.0.1", port });
    s.on("error", () => {});
    s.write(`POST /events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n[`);
    return s;
  });
}

test("sixteen slow authenticated bodies do not make /health answer 503", async () => {
  const held = slowBodies(16);
  try {
    await Bun.sleep(300);
    const t = performance.now();
    const h = await fetch(`${events}/health`);
    expect(h.status).toBe(200);
    expect(performance.now() - t).toBeLessThan(2000);
  } finally { for (const s of held) s.destroy(); }
}, 60_000);

test("a body that goes quiet is cut off after the idle limit, which frees its slot", async () => {
  const held = slowBodies(16);
  try {
    await Bun.sleep(300);
    // with every slot of this address taken, an ordinary request is refused for now ...
    const during = await fetch(`${events}/sessions`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(during.status).toBe(503);
    await during.body?.cancel();
    // ... and is served once the quiet bodies have been cut off (the idle limit is one second here; before the fix the wait was the 15 s deadline)
    await until(async () => { const r = await fetch(`${events}/sessions`, { headers: { authorization: `Bearer ${TOKEN}` } }); await r.body?.cancel(); return r.status === 200; }, 6000);
  } finally { for (const s of held) s.destroy(); }
}, 20000);

test("the start-up banner names the store by a home-relative path or its file name, never an absolute path", async () => {
  expect(banner).toContain("DB:");
  expect(banner).not.toContain(dir);
  expect(banner).toMatch(/DB:\s+obs\.db\b/); // the store sits outside the home folder here, so its file name is shown
  // under the home folder it is shown relative to it
  const d2 = mkdtempSync(join(tmpdir(), "obs-low3b-"));
  try {
    const home = join(d2, "home"); mkdirSync(join(home, ".local", "obs"), { recursive: true, mode: 0o700 });
    const p2 = freePort();
    const env = testEnv(d2, { OBS_PORT: String(p2), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_DB_PATH: join(home, ".local", "obs", "obs.db") });
    const child = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "pipe", stderr: "ignore", env });
    let out = "";
    (async () => { const dec = new TextDecoder(); for await (const c of child.stdout as any) out += dec.decode(c); })();
    try { await until(async () => (await fetch(`http://127.0.0.1:${p2}/health`)).ok); } finally { child.kill(); }
    expect(out).toContain(`DB:    ${["~", ".local/obs/obs.db"].join("/")}`);
    expect(out).not.toContain(d2);
  } finally { rmSync(d2, { recursive: true, force: true }); }
}, 30000);
