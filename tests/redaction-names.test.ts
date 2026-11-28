// Finding 4: redaction matches whole secret-bearing key names. Counts, rates and harmless words that contain "pass", "auth" or "token" are kept.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactValue, REDACTED } from "../adapters/shared/redact";
import extension from "../extension/pi-observability";

const KEY = ["s", "k-", "Zq9", "Xw8", "Vt7Ur6Ts5Rq4Pn3Om2"].join("");
const PLAIN = ["hunter", "2-", "plain"].join("");

test("harmless fields that only contain a secret-sounding word are kept", () => {
  const input = {
    tokens_per_second: 41, tokens: 120, token_usage: { input: 3, output: 4 }, tests_passed: 12, author: "a person", bypass_cache: true,
    cookie_count: 2, total_tokens: "55", max_tokens: 4096, token_limit: "8000", passenger: "x", authority: "board", compass: "n",
  };
  expect(redactValue(input)).toEqual(input);
});

test("fields that hold a credential are removed whatever the value type", () => {
  const out = redactValue({
    token: PLAIN, access_token: KEY, auth_token: PLAIN, refresh_token: PLAIN, id_token: PLAIN, accessToken: PLAIN, api_key: PLAIN, apiKey: PLAIN,
    secret: PLAIN, client_secret: PLAIN, password: PLAIN, passwd: PLAIN, cookie: PLAIN, "set-cookie": PLAIN, authorization: PLAIN, Authorization: PLAIN,
    private_key: PLAIN, credentials: { user: "u", pw: PLAIN }, session_token: PLAIN,
  }) as Record<string, unknown>;
  for (const [k, v] of Object.entries(out)) expect(v, k).toBe(REDACTED);
});

test("a key-shaped string is still caught under any name", () => {
  const out = redactValue({ note: `see ${KEY}`, nested: { list: [KEY] }, tokens: KEY }) as any;
  expect(JSON.stringify(out)).not.toContain(KEY);
});

test("a figure about a credential (its length, its count) is kept, a figure under a count name too", () => {
  expect(redactValue({ password_length: 8, secret_count: 0, token_limit: 9, cookie_count: 3 })).toEqual({ password_length: 8, secret_count: 0, token_limit: 9, cookie_count: 3 });
});

// ── T100: what the extension itself sends at the end of an assistant turn ──
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
type Handler = (event: any, ctx: any) => Promise<void> | void;

async function turn(generationMs: number, outputTokens: number) {
  // generationMs 0 freezes the clock, so the turn is exactly zero long however loaded the machine is
  const realNow = Date.now;
  if (generationMs === 0) { const t = realNow(); Date.now = () => t; }
  const d = mkdtempSync(join(tmpdir(), "obs-tps-")); roots.push(d);
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
  const handlers = new Map<string, Handler>();
  const saved: Record<string, string | undefined> = {};
  const env = { OBS_LOCAL_STATE: join(d, "state"), OBS_SERVER_URL: `http://127.0.0.1:${srv.port}`, OBS_AUTH_TOKEN: "token-for-the-speed-test-1234", OBS_SEND_TIMEOUT_MS: "200" };
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const pi: any = { registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {}, on: (n: string, h: Handler) => handlers.set(n, h), version: "1.0.0" };
  try {
    extension(pi);
    const ctx = { cwd: join(d, "work"), sessionManager: { getSessionId: () => "session-tps", getSessionFile: () => undefined }, model: { provider: "p", id: "m" }, ui: { notify: () => {} } };
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    await handlers.get("turn_start")?.({ turnIndex: 0 }, ctx);
    await handlers.get("message_update")?.({ assistantMessageEvent: { type: "text_delta" } }, ctx);
    if (generationMs > 0) await Bun.sleep(generationMs);
    await handlers.get("message_end")?.({ message: { role: "assistant", content: [{ type: "text", text: "hi" }], usage: { input: 10, output: outputTokens, totalTokens: 10 + outputTokens } } }, ctx);
    await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
  } finally {
    Date.now = realNow;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    srv.stop(true);
  }
  const dir = join(d, "state", "capture-buffer");
  const lines = readdirSync(dir).filter((f) => f.endsWith(".ndjson")).flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  return lines.find((e) => e.name === "assistant_message" || e.name === "assistant.message" || JSON.stringify(e).includes("tokens_per_second"));
}

test("T100: a turn of 200 tokens over a long enough generation leaves the extension with the speed as an observed number Reading", async () => {
  const e = await turn(250, 200);
  const r = e.payload.tokens_per_second;
  expect(r, JSON.stringify(e.payload)).toBeObject();
  expect(r.measure).toBe("tokens_per_second");
  expect(r.state).toBe("observed");
  expect(typeof r.value).toBe("number");
  expect(r.value).toBeGreaterThan(100);
  expect(e.payload.usage.total_tokens).toBe(210);
});

test("T100: a turn too short to measure leaves the extension with an unavailable Reading, never a number and never observed", async () => {
  const e = await turn(0, 200);
  const r = e.payload.tokens_per_second;
  expect(r.state).toBe("unavailable");
  expect(r.value).toBeNull();
  expect(r.reason).toContain("short generation time");
});

// ── T082: an event driven through the extension leaves it redacted ──
test("T082: a tool call and a tool result carrying a key-shaped value and a home folder leave the extension redacted, in the buffered event", async () => {
  const d = mkdtempSync(join(tmpdir(), "obs-t082-")); roots.push(d);
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
  const secret = ["s", "k", "-", "abcdefghijklmnopqrstuvwx1234"].join("");
  const ghp = ["gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("");
  const home = ["", "home", "someone", "project"].join("/");
  const saved: Record<string, string | undefined> = {};
  const env = { OBS_LOCAL_STATE: join(d, "state"), OBS_SERVER_URL: `http://127.0.0.1:${srv.port}`, OBS_AUTH_TOKEN: "token-for-the-t082-test-1234", OBS_SEND_TIMEOUT_MS: "200", OBS_PAYLOAD_CAPTURE: "on" };
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const handlers = new Map<string, Handler>();
  const pi: any = { registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {}, on: (n: string, h: Handler) => handlers.set(n, h), version: "1.0.0" };
  try {
    extension(pi);
    const ctx = { cwd: join(d, "work"), sessionManager: { getSessionId: () => "session-t082", getSessionFile: () => undefined }, model: { provider: "p", id: "m" }, ui: { notify: () => {} } };
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    await handlers.get("tool_call")?.({ toolCallId: "c1", toolName: "bash", input: { command: `curl -H "Authorization: Bearer ${secret}" ${home}/x`, api_key: ghp } }, ctx);
    await handlers.get("tool_result")?.({ toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: `token ${secret} at ${home}` }], isError: false }, ctx);
    await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    srv.stop(true);
  }
  const dir = join(d, "state", "capture-buffer");
  const text = readdirSync(dir).filter((f) => f.endsWith(".ndjson")).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  const names = text.split("\n").filter(Boolean).map((l) => JSON.parse(l).name);
  expect(names).toContain("tool.start");
  expect(names).toContain("tool.end");
  expect(text).toContain("tool_name");
  expect(text).toContain("content_text"); // capture is on, so the text is sent, and only after redaction
  expect(text).not.toContain(secret);
  expect(text).not.toContain(ghp);
  expect(text).not.toContain(home);
  expect(text, text.slice(0, 1500)).toContain("[redacted]");
}, 60_000);
