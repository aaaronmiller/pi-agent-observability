// Finding 5: three stores that kept text as sent: the projects snapshot, the legacy type and ts, and the envelope version.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { validateEvent } from "../shared/envelope";
import { testEnv, freePort, until } from "./harness";

const KEY = ["s", "k-", "Zq9", "Xw8", "Vt7Ur6Ts5Rq4Pn3Om2"].join("");
const HOMEDIR = ["", "ho" + "me", ["some", "one"].join("")].join("/");
const TOKEN = "unredacted-token-1234567890";
let dir: string, srv: { kill(): void }, url: string;
const auth = { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-unred-"));
  const env = testEnv(dir, { OBS_PORT: String(freePort()), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN });
  srv = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env });
  url = `http://127.0.0.1:${env.OBS_PORT}`;
  await until(async () => (await fetch(`${url}/health`)).ok);
}, 30000);
afterAll(() => { srv?.kill(); rmSync(dir, { recursive: true, force: true }); });

test("the projects snapshot is stored with key-shaped values and home folders removed", async () => {
  const snap = { generatedAt: "2026-11-27T10:00:00.000Z", projects: [{ name: `proj-${KEY}`, path: `${HOMEDIR}/code/p`, note: `token ${KEY}` }], extra: { api_key: KEY } };
  const r = await fetch(`${url}/projects`, { method: "POST", headers: auth, body: JSON.stringify(snap) });
  expect(r.status).toBe(200);
  const text = await (await fetch(`${url}/projects`, { headers: auth })).text();
  expect(text).not.toContain(KEY);
  expect(text).not.toContain("someone");
}, 60_000);

test("the legacy type and ts are scrubbed before they are stored", async () => {
  const evt = { event_id: "e-legacy-1", type: `custom-${KEY}`, session_id: "s-legacy", seq: 1, ts: `2026-11-27T10:00:00.000Z ${KEY}`, cwd: "", payload: {} };
  const r = await fetch(`${url}/events`, { method: "POST", headers: auth, body: JSON.stringify([evt]) });
  expect(r.status).toBe(200);
  const ev = await (await fetch(`${url}/sessions/s-legacy/events`, { headers: auth })).text();
  const list = await (await fetch(`${url}/sessions`, { headers: auth })).text();
  expect(ev).not.toContain(KEY);
  expect(list).not.toContain(KEY);
}, 60_000);

test("an envelope_version that is not a plain version number is refused and never stored or shown", async () => {
  const v = validateEvent({ envelope_version: KEY.slice(0, 30), producer_id: "p", producer_epoch: 1, seq: 1, source: "s", machine_id: "m", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "n", payload: {} });
  expect(v.ok).toBe(false);
  if (!v.ok) { expect(v.refusal_reason).toBe("invalid_version"); expect(v.envelope_version).toBeNull(); }
  for (const bad of [["1", "0", "0", "0"].join("."), "v1", "1 ", "1e3", "-1", "١"]) {
    const r = validateEvent({ envelope_version: bad, producer_id: "p", producer_epoch: 1, seq: 1, source: "s", machine_id: "m", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "n", payload: {} });
    expect(r.ok, bad).toBe(false);
  }
  const d = mkdtempSync(join(tmpdir(), "obs-unred-v-"));
  try {
    const store = openEventStore(join(d, "s", "e.sqlite"));
    ingestBatch(store, [{ envelope_version: KEY.slice(0, 30), producer_id: "p", producer_epoch: 1, seq: 1, source: "src", machine_id: "m", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "n", payload: {} }]);
    expect(JSON.stringify(store.db.query("SELECT * FROM refusals").all())).not.toContain(KEY.slice(0, 20));
    expect(JSON.stringify(store.db.query("SELECT * FROM events").all())).not.toContain(KEY.slice(0, 20));
    store.close();
  } finally { rmSync(d, { recursive: true, force: true }); }
  const cov = await (await fetch(`${url}/read/coverage`, { headers: { authorization: `Bearer ${TOKEN}`, host: new URL(url).host } })).text();
  expect(cov).not.toContain(KEY.slice(0, 20));
}, 60_000);
