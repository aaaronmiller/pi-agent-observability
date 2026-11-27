// Finding 2: the events server and the views server refuse the same hosts and origins, so a write refused directly cannot succeed through views.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { testEnv, freePort, until } from "./harness";
import { createViewsServer } from "../apps/observability/views-server";

const TOKEN = "origin-guard-token-1234567890";
const ROOT = join(import.meta.dir, "..");
let dir: string, proc: { kill(): void }, views: { stop(f?: boolean): void; port: number };
let eventsBase: string, viewsBase: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-origin-"));
  const port = freePort();
  proc = Bun.spawn(["bun", "run", join(ROOT, "apps/observability/server.ts")], { cwd: ROOT, stdout: "ignore", stderr: "ignore", env: testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN }) });
  eventsBase = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${eventsBase}/health`)).ok);
  views = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: createViewsServer({ eventsUrl: eventsBase }).fetch }) as any;
  viewsBase = `http://127.0.0.1:${views.port}`;
});
afterAll(() => { proc?.kill(); views?.stop(true); rmSync(dir, { recursive: true, force: true }); });

/** A raw request, so the Host header can say anything (fetch may overwrite it). */
function raw(base: string, method: string, path: string, headers: Record<string, string>, body = ""): Promise<{ status: number; head: string }> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const s = connect({ host: u.hostname, port: Number(u.port) });
    let buf = "";
    const done = () => { s.destroy(); resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(buf)?.[1] ?? 0), head: buf.split("\r\n\r\n")[0] }); };
    s.on("data", (d) => {
      buf += d.toString();
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      const len = Number(/content-length: (\d+)/i.exec(buf.slice(0, end))?.[1] ?? 0);
      if (buf.length - end - 4 >= len) done();
    });
    s.on("close", done);
    s.on("error", reject);
    const h = { Host: u.host, Connection: "close", "Content-Length": String(Buffer.byteLength(body)), ...headers };
    s.write(`${method} ${path} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${body}`);
  });
}

const bearer = { Authorization: `Bearer ${TOKEN}` };
const events = JSON.stringify([]);

for (const [name, get] of [["events server", () => eventsBase], ["views server", () => viewsBase]] as const) {
  test(`${name}: a write from a foreign origin is refused`, async () => {
    const r = await raw(get(), "POST", "/events", { ...bearer, Origin: "http://evil.example", "Content-Type": "application/json" }, events);
    expect(r.status).toBe(403);
  });
  test(`${name}: a write from a foreign localhost port is refused`, async () => {
    const r = await raw(get(), "POST", "/events", { ...bearer, Origin: "http://127.0.0.1:9", "Content-Type": "application/json" }, events);
    expect(r.status).toBe(403);
  });
  test(`${name}: a rebinding host name is refused`, async () => {
    const r = await raw(get(), "GET", "/health", { Host: "rebind.example" });
    expect(r.status).toBe(403);
  });
  test(`${name}: a write that relies on the session cookie and names no origin is refused`, async () => {
    const login = await raw(get(), "POST", "/login", bearer);
    expect(login.status).toBe(200);
    const cookie = /set-cookie: (obs_session=[^;]+)/i.exec(login.head)?.[1];
    expect(cookie).toBeTruthy();
    const r = await raw(get(), "POST", "/events", { Cookie: cookie!, "Content-Type": "application/json" }, events);
    expect(r.status).toBe(403);
  });
  test(`${name}: a same-origin write and a bearer write with no origin are served`, async () => {
    const u = new URL(get());
    const same = await raw(get(), "POST", "/events", { ...bearer, Origin: `http://${u.host}`, "Content-Type": "application/json" }, events);
    expect(same.status).toBe(200);
    const none = await raw(get(), "POST", "/events", { ...bearer, "Content-Type": "application/json" }, events);
    expect(none.status).toBe(200);
  });
}
