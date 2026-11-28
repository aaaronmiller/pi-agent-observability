// Finding 6: one request cannot cost unbounded memory or time. Same cases against the events server and the views server.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { testEnv, freePort, until } from "./harness";
import { createViewsServer } from "../apps/observability/views-server";

const TOKEN = "body-limits-token-1234567890";
const FIXED = { 408: "request timed out", 413: "request too large", 503: "server busy" } as const;
let dir: string, proc: { kill(): void }, views: { stop(f?: boolean): void; port: number };
let bases: Record<string, string>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-limits-"));
  const port = freePort();
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN, OBS_BODY_DEADLINE_MS: "600", OBS_MAX_IN_FLIGHT_PER_CLIENT: "3", OBS_MAX_IN_FLIGHT_AUTHENTICATED: "3", OBS_MAX_IN_FLIGHT: "50" });
  proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env });
  const events = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${events}/health`)).ok);
  views = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: createViewsServer({ eventsUrl: events, limits: { bodyDeadlineMs: 600, maxInFlightPerClient: 3, maxInFlight: 50 } }).fetch }) as any;
  bases = { "events server": events, "views server": `http://127.0.0.1:${views.port}` };
}, 30000);
afterAll(() => { proc?.kill(); views?.stop(true); rmSync(dir, { recursive: true, force: true }); });

type Conn = { s: Socket; reply: Promise<{ status: number; body: string }> };
function open(base: string, headers: Record<string, string>): Conn {
  const u = new URL(base);
  const s = connect({ host: u.hostname, port: Number(u.port) });
  let buf = "";
  const reply = new Promise<{ status: number; body: string }>((resolve) => {
    const done = () => { s.destroy(); const i = buf.indexOf("\r\n\r\n"); resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(buf)?.[1] ?? 0), body: i < 0 ? "" : buf.slice(i + 4) }); };
    s.on("data", (d) => { buf += d.toString(); const i = buf.indexOf("\r\n\r\n"); if (i >= 0) { const len = Number(/content-length: (\d+)/i.exec(buf)?.[1] ?? NaN); if (!Number.isNaN(len) && buf.length - i - 4 >= len) done(); } });
    s.on("close", done); s.on("error", () => done());
  });
  const h = { Host: u.host, Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...headers };
  s.write(`POST /events HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
  return { s, reply };
}
const within = <T,>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, r) => setTimeout(() => r(new Error("no answer in time")), ms))]);

for (const name of ["events server", "views server"]) {
  test(`${name}: a declared length over the limit is refused with a fixed message`, async () => {
    const c = open(bases[name], { "Content-Length": String(50 * 1024 * 1024) });
    const r = await within(c.reply, 5000);
    expect(r.status).toBe(413);
    expect(r.body).toContain(FIXED[413]);
  });
  test(`${name}: a chunked body over the limit is refused while it streams`, async () => {
    const c = open(bases[name], { "Transfer-Encoding": "chunked" });
    const chunk = Buffer.alloc(512 * 1024, 0x61);
    const send = async () => { for (let i = 0; i < 40; i++) { if (c.s.destroyed) return; c.s.write(`${chunk.length.toString(16)}\r\n`); c.s.write(chunk); c.s.write("\r\n"); await Bun.sleep(5); } };
    void send();
    const r = await within(c.reply, 8000);
    expect(r.status).toBe(413);
    expect(r.body).toContain(FIXED[413]);
  }, 60_000);
  test(`${name}: a body that trickles past the deadline is refused`, async () => {
    const c = open(bases[name], { "Content-Length": "1000" });
    let sent = 0;
    const t = setInterval(() => { if (!c.s.destroyed && sent < 1000) { c.s.write("x"); sent++; } }, 150);
    try {
      const r = await within(c.reply, 6000);
      expect(r.status).toBe(408);
      expect(r.body).toContain(FIXED[408]);
      expect(sent).toBeLessThan(20);
    } finally { clearInterval(t); }
  });
  test(`${name}: requests beyond the per-client cap are refused, and the cap frees up afterwards`, async () => {
    const held = [0, 1, 2].map(() => open(bases[name], { "Content-Length": "1000" }));
    await Bun.sleep(150);
    const over = open(bases[name], { "Content-Length": "2" });
    over.s.write("[]");
    const r = await within(over.reply, 5000);
    expect(r.status).toBe(503);
    expect(r.body).toContain(FIXED[503]);
    for (const h of held) h.s.destroy();
    await Bun.sleep(1200);
    const ok = open(bases[name], { "Content-Length": "2" });
    ok.s.write("[]");
    expect((await within(ok.reply, 5000)).status).toBe(200);
  }, 60_000);
}
