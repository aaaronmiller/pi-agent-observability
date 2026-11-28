// Review 3, finding 9: each test here kills one small change that survived the whole suite. The comment above each says which.
// Every key-shaped value is built from parts.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactText, redactValue } from "../adapters/shared/redact";
import { CaptureBuffer } from "../adapters/shared/buffer";
import { bindPolicy, createAccess, MIN_TOKEN_LENGTH } from "../apps/observability/access";
import { LimitError, readBodyLimited } from "../apps/observability/limits";
import extension from "../extension/pi-observability";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

// kills: redactText stopping after the first rule that changes the text (one string holds many kinds of secret and personal text)
test("one string with every kind of secret is cleaned of all of them, and cleaning twice changes nothing more", () => {
  const key = ["s", "k-", "abcdefghij", "klmnopqrst", "uv"].join("");
  const pw = ["hun", "ter2", "-pw"].join("");
  const tok = ["fix", "tok", "0123456789"].join("");
  const mailbox = ["alice", "example.org"].join("@");
  const homeDir = ["/ho", "me/someone"].join("");
  const text = `open ${homeDir}/work then curl -u bob:${pw} https://x.example/a?password=${pw} with ${key} and Cookie: sid=${tok}; write to ${mailbox}`;
  const once = redactText(text);
  for (const s of ["someone", pw, key, tok, mailbox, "bob:"]) expect(once, s).not.toContain(s);
  expect(redactText(once)).toBe(once);
  // the same through an object: key names and every nested value
  const v = JSON.stringify(redactValue({ a: [{ note: text }], [`password=${pw}`]: 1 }));
  for (const s of ["someone", pw, key, tok, mailbox]) expect(v, s).not.toContain(s);
});

// kills: peek returning one more or one fewer than asked, or the whole file
test("peek returns exactly the number asked for, from the front, and no more than there are", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-peek-")); roots.push(d);
  const b = new CaptureBuffer(join(d, "buf"), "p", { limitBytes: 1_000_000, machineId: "m", lossEvent: (l: any) => ({ producer_id: "p", producer_epoch: 1, seq: 9000 + l.from_seq, name: "capture.loss", kind: "risk", payload: l }) });
  for (let i = 1; i <= 5; i++) b.append({ producer_id: "p", producer_epoch: 1, seq: i, session_id: "s", name: "heartbeat", payload: {} });
  expect(b.peek(0)).toEqual([]);
  expect(b.peek(1).map((e) => e.seq)).toEqual([1]);
  expect(b.peek(2).map((e) => e.seq)).toEqual([1, 2]);
  expect(b.peek(4).map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  expect(b.peek(5).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  expect(b.peek(6).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  b.ack(b.peek(2));
  expect(b.peek(2).map((e) => e.seq)).toEqual([3, 4]);
});

// kills: the minimum token length moved by one, for the access token, a read-only token and the bind check
test("a token of 15 characters is refused and one of 16 is accepted, for the access token and a read-only token", () => {
  expect(MIN_TOKEN_LENGTH).toBe(16);
  const t15 = "a".repeat(15), t16 = "b".repeat(16), main = "m".repeat(24);
  expect(bindPolicy("127.0.0.1", t15).ok).toBe(false);
  expect(bindPolicy("127.0.0.1", t16).ok).toBe(true);
  expect(bindPolicy("0.0.0.0", t15).ok).toBe(false);
  expect(bindPolicy("0.0.0.0", t16).ok).toBe(true);
  const a = createAccess({ token: main, readOnlyTokens: [t15, t16] });
  const as = (t: string) => new Request("http://127.0.0.1/x", { headers: { Host: "127.0.0.1", Authorization: `Bearer ${t}` } });
  expect(a.check(as(t15)).ok).toBe(false);
  expect(a.check(as(t16)).ok).toBe(true);
  expect(a.checkWrite(as(t16))).toEqual({ ok: false, reason: "read_only" });
});

// kills: a session still valid at the moment it ends (the end check moved from "at or after" to "after")
test("a session is valid just before its end time and not at it", () => {
  let t = 1_000_000;
  const main = "m".repeat(24);
  const a = createAccess({ token: main, sessionTtlMs: 5000, now: () => t });
  const sid = /obs_session=([^;]+)/.exec(a.login(new Request("http://127.0.0.1/login", { method: "POST", headers: { Host: "127.0.0.1", Authorization: `Bearer ${main}` } })).headers.get("set-cookie")!)![1];
  const ok = () => a.check(new Request("http://127.0.0.1/x", { headers: { Host: "127.0.0.1", cookie: `obs_session=${sid}` } })).ok;
  expect(ok()).toBe(true);
  t = 1_000_000 + 4999; expect(ok()).toBe(true);
  t = 1_000_000 + 5000; expect(ok()).toBe(false);
  t = 1_000_000 + 4999; expect(ok()).toBe(false); // it was dropped, not only refused once
});

// kills: only gzip refused (any other content encoding, in any case or list, must be refused; none and identity accepted)
test("every content encoding but none or identity is refused with 415", async () => {
  const limits = { maxBytes: 1000, bodyDeadlineMs: 1000 };
  const send = (enc?: string) => readBodyLimited(new Request("http://x/", { method: "POST", body: "{}", headers: enc === undefined ? {} : { "content-encoding": enc } }), limits);
  for (const enc of ["gzip", "GZIP", "br", "deflate", "zstd", "compress", "gzip, br", "x-unknown"]) {
    const e = await send(enc).then(() => null, (x) => x);
    expect(e instanceof LimitError && e.status, enc).toBe(415);
  }
  for (const enc of [undefined, "", "identity", " Identity "]) expect((await send(enc)).byteLength, String(enc)).toBe(2);
});

// kills: the circuit open one millisecond too long or too short (it is closed again exactly at its end time, open one millisecond before)
test("after three failed sends the extension stops until exactly the circuit time, then tries again", async () => {
  const d = mkdtempSync(join(tmpdir(), "obs-circuit-")); roots.push(d);
  let requests = 0;
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) { if (new URL(req.url).pathname !== "/health") requests++; return new Response("no", { status: 500 }); } });
  const handlers = new Map<string, (e: any, c: any) => any>();
  const env = { OBS_LOCAL_STATE: join(d, "state"), OBS_SERVER_URL: `http://127.0.0.1:${srv.port}`, OBS_AUTH_TOKEN: "token-for-the-circuit-test", OBS_CIRCUIT_MS: "1000", OBS_SEND_TIMEOUT_MS: "2000" };
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const realNow = Date.now;
  const F = realNow();
  let clock = F;
  const pi: any = { registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {}, on: (n: string, h: any) => handlers.set(n, h), version: "1.0.0" };
  const wait = async (f: () => boolean, ms: number) => { const end = realNow() + ms; while (realNow() < end && !f()) await Bun.sleep(25); };
  const ctx = { cwd: join(d, "work"), sessionManager: { getSessionId: () => "session-circuit", getSessionFile: () => undefined }, model: { provider: "p", id: "m" }, ui: { notify: () => {} } };
  try {
    mkdirSync(join(d, "work"), { recursive: true });
    extension(pi);
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    Date.now = () => clock;
    for (let i = 0; i < 60; i++) await handlers.get("turn_start")?.({ turnIndex: i }, ctx);
    await wait(() => requests >= 3, 6000);
    expect(requests).toBe(3);
    await Bun.sleep(150);                    // the third failure has set the circuit end to F + 1000
    clock = F + 999;                         // one millisecond before it ends: nothing is sent
    await Bun.sleep(2600);
    expect(requests).toBe(3);
    clock = F + 1000;                        // exactly at its end: the next scheduled try goes out
    await wait(() => requests >= 4, 4500);
    expect(requests).toBeGreaterThanOrEqual(4);
  } finally {
    Date.now = realNow;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx); } catch { /* the intake answers 500 on purpose */ }
    srv.stop(true);
  }
}, 30_000);
