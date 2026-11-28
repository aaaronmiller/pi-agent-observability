// Finding 5: redaction gaps. Key-shaped values are built from parts so no tracked file holds a flaggable string.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactText, redactValue, REDACTED } from "../adapters/shared/redact";
import { openEventStore, createDb } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { ENVELOPE_VERSION } from "../shared/envelope";
import { testEnv, freePort, until } from "./harness";

const KEY = ["s", "k-", "Zq9", "Xw8", "Vt7Ur6Ts5Rq4Pn3Om2"].join("");
const PASS = ["hunter", "2-", "plain"].join("");
const PERSON = ["some", "one"].join("");
const HOMEDIR = ["", "ho" + "me", PERSON].join("/");
const base = { envelope_version: ENVELOPE_VERSION, producer_id: "p", producer_epoch: 1, seq: 1, source: "harness-a", machine_id: "machine-a", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "session.start", payload: {} };

test("a password inside a URL is removed", () => {
  const out = redactText(`fetch https://alice:${PASS}@example.test/path and http://bob:${PASS}@host:8080`);
  expect(out).not.toContain(PASS);
  expect(out).toContain("example.test");
});
test("password, secret and api_key written as text are removed in colon, equals and JSON forms", () => {
  for (const text of [`password: ${PASS}`, `PASSWORD=${PASS}`, `{"api_key": "${PASS}"}`, `{'secret':'${PASS}'}`, `db password is ${PASS} ok`.replace("is ", ": "), `"password":"${PASS}"`, `api_key=${PASS}`]) {
    const out = redactText(text);
    expect(out, text).not.toContain(PASS);
  }
  expect(redactText("the password policy is documented")).toBe("the password policy is documented");
  expect(redactText("ordinary sentence: nothing here")).toBe("ordinary sentence: nothing here");
});
test("token counts, null tokens and token state words are kept; a real token is removed", () => {
  const out = redactValue({ tokens_in: null, tokens_out: 12, tokens_state: "unavailable", token_state: "observed", total_tokens: 5, cache_tokens: null, access_token: KEY, token: PASS, auth_token: null }) as any;
  expect(out.tokens_in).toBeNull(); expect(out.tokens_out).toBe(12); expect(out.tokens_state).toBe("unavailable"); expect(out.token_state).toBe("observed");
  expect(out.total_tokens).toBe(5); expect(out.cache_tokens).toBeNull(); expect(out.auth_token).toBeNull();
  expect(out.access_token).toBe(REDACTED); expect(out.token).toBe(REDACTED);
});
test("a secret in any envelope field outside the payload is removed on intake", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-redgap-"));
  try {
    const store = openEventStore(join(d, "s", "e.sqlite"));
    const ev = { ...base, source: `h-${KEY}`, session_id: `x-${KEY}`, project_id: `${KEY}`, task_id: `t=${KEY}`, harness: `${KEY}`, locator: `${KEY}`, name: `n-${KEY}` };
    ingestBatch(store, [ev], { redact: (p) => redactValue(p) as Record<string, unknown> });
    const rows = JSON.stringify(store.db.query("SELECT * FROM events").all());
    expect(rows).not.toContain(KEY);
    store.db.close();
  } finally { rmSync(d, { recursive: true, force: true }); }
});
test("a refusal does not echo an unknown field name, and the refused source is scrubbed", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-redgap-"));
  try {
    const store = openEventStore(join(d, "s", "e.sqlite"));
    const ans = ingestBatch(store, [{ ...base, [`field-${KEY}`]: 1 }, { ...base, source: `src-${KEY}`, seq: "bad" }], { redact: (p) => redactValue(p) as Record<string, unknown> });
    expect(ans.refused.length).toBe(2);
    expect(JSON.stringify(ans)).not.toContain(KEY);
    expect(JSON.stringify(store.db.query("SELECT * FROM events").all())).not.toContain(KEY);
    expect(JSON.stringify(store.db.query("SELECT * FROM refusals").all())).not.toContain(KEY);
    store.db.close();
  } finally { rmSync(d, { recursive: true, force: true }); }
});
test("the legacy store file is owner-only", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-redgap-"));
  try {
    const p = join(d, "legacy", "obs.db");
    const db = createDb(p);
    db.run("CREATE TABLE IF NOT EXISTS t (x)"); db.run("INSERT INTO t VALUES (1)");
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(statSync(join(d, "legacy")).mode & 0o077).toBe(0);
    db.close();
  } finally { rmSync(d, { recursive: true, force: true }); }
});

let dir: string, srv: { kill(): void }, url: string;
const TOKEN = "redgap-token-1234567890";
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-redgap-srv-"));
  const env = testEnv(dir, { OBS_PORT: String(freePort()), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN });
  srv = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env });
  url = `http://127.0.0.1:${env.OBS_PORT}`;
  await until(async () => (await fetch(`${url}/health`)).ok);
}, 30000);
afterAll(() => { srv?.kill(); rmSync(dir, { recursive: true, force: true }); });

test("the legacy path stores a scrubbed cwd, session_file and payload", async () => {
  const evt = { event_id: "e1", type: "custom", session_id: "s1", seq: 1, ts: "2026-11-27T10:00:00.000Z", cwd: `${HOMEDIR}/proj/${KEY}`, session_file: `${HOMEDIR}/.pi/${KEY}.jsonl`, agent_name: `a-${KEY}`, payload: { url: `https://u:${PASS}@x.test/` } };
  const r = await fetch(`${url}/events`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify([evt]) });
  expect(r.status).toBe(200);
  const s = await (await fetch(`${url}/sessions/s1`, { headers: { Authorization: `Bearer ${TOKEN}` } })).text();
  const ev = await (await fetch(`${url}/sessions/s1/events`, { headers: { Authorization: `Bearer ${TOKEN}` } })).text();
  for (const t of [s, ev]) { expect(t).not.toContain(KEY); expect(t).not.toContain(PASS); expect(t).not.toContain(PERSON); }
  expect(statSync(join(dir, "state", "legacy", "obs.db")).mode & 0o777).toBe(0o600);
}, 60_000);
