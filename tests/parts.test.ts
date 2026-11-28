import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENVELOPE_VERSION } from "../shared/envelope";
import { testEnv, freePort, until } from "./harness";

const TOKEN = "parts-test-token-1234567890";
const ROOT = join(import.meta.dir, "..");
const dirs: string[] = [];
const procs: { kill(): void }[] = [];
afterAll(() => { for (const p of procs) p.kill(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const event = { envelope_version: ENVELOPE_VERSION, producer_id: "p", producer_epoch: 1, seq: 1, source: "harness-a", machine_id: "machine-a", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "session.start", session_id: "s-parts", payload: {} };
const auth = { Authorization: `Bearer ${TOKEN}` };

test("with the views part stopped, events posted to the events part are stored, and appear when the views part starts", async () => {
  const d = mkdtempSync(join(tmpdir(), "obs-parts-")); dirs.push(d);
  const port = freePort();
  const events = Bun.spawn(["bun", "run", join(ROOT, "apps/observability/server.ts")], {
    cwd: ROOT, stdout: "ignore", stderr: "ignore",
    env: testEnv(d, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN }),
  });
  procs.push(events);
  const base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/health`)).ok);

  // The events part serves no screen of its own.
  expect([401, 404]).toContain((await fetch(`${base}/`)).status);
  const post = await fetch(`${base}/events`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify([event]) });
  expect(post.status).toBeLessThan(300);
  const seen: any = await (await fetch(`${base}/read/session?session=s-parts`, { headers: auth })).json();
  expect(seen.found).toBe(true);

  // The views part starts afterwards and shows what was stored while it was stopped.
  const { createViewsServer } = await import("../apps/observability/views-server");
  const views = createViewsServer({ eventsUrl: base });
  const vs = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: views.fetch });
  procs.push({ kill: () => vs.stop(true) });
  const vbase = `http://127.0.0.1:${vs.port}`;
  const page = await fetch(`${vbase}/`);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toContain("text/html");
  expect(await fetch(`${vbase}/..%2f..%2fserver.ts`)).toHaveProperty("status", 404);
  const viaViews: any = await (await fetch(`${vbase}/read/session?session=s-parts`, { headers: auth })).json();
  expect(viaViews.found).toBe(true);
  expect((await fetch(`${vbase}/read/session?session=s-parts`)).status).toBe(401); // the views part adds no access of its own
  const list = await fetch(`${vbase}/sessions`, { headers: auth });
  expect(list.status).toBe(200);
}, 60_000);

test("with the events part stopped the views part says so and does not answer from nothing", async () => {
  const views = createViews("http://127.0.0.1:1");
  const r = await views.fetch(new Request("http://127.0.0.1/sessions", { headers: { ...auth, host: "127.0.0.1" } }));
  expect(r.status).toBe(503);
  expect(await r.json()).toMatchObject({ state: "unavailable" });
  expect((await views.fetch(new Request("http://127.0.0.1/", { headers: { host: "127.0.0.1" } }))).status).toBe(200); // the screen itself still loads
}, 60_000);

import { createViewsServer } from "../apps/observability/views-server";
function createViews(eventsUrl: string) { return createViewsServer({ eventsUrl }); }
