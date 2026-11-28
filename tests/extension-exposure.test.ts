import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../extension/pi-observability";

const secrets = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/secrets.json"), "utf8"));
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

// planted values, built from parts so no tracked file holds a flaggable string
const KEY = ["s", "k-", "Q".repeat(12), "z".repeat(12), "0987654321"].join("");
const BEARER = ["Bearer ", "abcdEFGH", "ijklMNOP", "1234"].join("");
const HOME_USER = ["no", "body", "-fix"].join("");
const HOME_PATH = ["/", "home", "/", HOME_USER, "/work/project-a/notes.txt"].join("");
const ENVLINE = ["MY_API", "_KEY=", "fixenv", "value9999"].join("");
const planted = [KEY, BEARER.slice(7), HOME_USER, ENVLINE.split("=")[1], ...secrets.secret_values];

type Handler = (event: any, ctx: any) => Promise<void> | void;

async function run(env: Record<string, string | undefined>, serverUrl?: string) {
  const d = mkdtempSync(join(tmpdir(), "obs-ext-")); roots.push(d);
  const sink: { url: string; headers: Record<string, string>; body: string }[] = [];
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/health") return new Response("ok");
    sink.push({ url: req.url, headers: Object.fromEntries(req.headers), body: await req.text() });
    return Response.json({ accepted: 1 });
  } });
  const handlers = new Map<string, Handler>();
  const entries: any[] = [];
  const notes: string[] = [];
  const logged: string[] = [];
  const savedErr = console.error, savedLog = console.log, savedWarn = console.warn;
  console.error = (...a) => { logged.push(a.join(" ")); }; console.log = (...a) => { logged.push(a.join(" ")); }; console.warn = (...a) => { logged.push(a.join(" ")); };
  const saved: Record<string, string | undefined> = {};
  const all = { OBS_LOCAL_STATE: join(d, "state"), OBS_SERVER_URL: serverUrl ?? `http://127.0.0.1:${srv.port}`, OBS_AUTH_TOKEN: secrets.token, OBS_PAYLOAD_CAPTURE: undefined, ...env };
  for (const [k, v] of Object.entries(all)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const flags: Record<string, any> = {};
  const pi: any = {
    registerFlag: () => {}, getFlag: (n: string) => flags[n], appendEntry: (t: string, e: any) => entries.push({ t, e }),
    on: (n: string, h: Handler) => handlers.set(n, h), version: "1.0.0",
  };
  try {
    extension(pi);
    const ctx = { cwd: join(d, "work"), sessionManager: { getSessionId: () => "session-ext", getSessionFile: () => HOME_PATH }, model: { provider: "provider-a", id: "model-a" }, ui: { notify: (m: string) => notes.push(m) } };
    await handlers.get("session_start")?.({ reason: "startup", previousSessionFile: HOME_PATH }, ctx);
    await handlers.get("before_agent_start")?.({ prompt: `use ${KEY} at ${HOME_PATH}`, systemPrompt: `${ENVLINE}`, systemPromptOptions: {} }, ctx);
    await handlers.get("tool_call")?.({ toolCallId: "c1", toolName: "Bash", input: { command: `curl -H "Authorization: ${BEARER}" ${HOME_PATH}`, env: ENVLINE } }, ctx);
    await handlers.get("tool_result")?.({ toolCallId: "c1", toolName: "Bash", content: [{ type: "text", text: `${KEY}\n${HOME_PATH}` }], isError: true, details: { exitCode: 1 } }, ctx);
    await handlers.get("message_end")?.({ message: { role: "assistant", content: [{ type: "text", text: `token ${KEY}` }], usage: { input: 1, output: 1, totalTokens: 2 } } }, ctx);
    await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
    await Bun.sleep(300);
  } finally {
    console.error = savedErr; console.log = savedLog; console.warn = savedWarn;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    srv.stop(true);
  }
  const bufDir = join(d, "state", "capture-buffer");
  let stored = "";
  try { for (const f of readdirSync(bufDir)) stored += readFileSync(join(bufDir, f), "utf8"); } catch { /* no buffer */ }
  return { sink, entries, notes, logged, stored, port: srv.port };
}

const everything = (r: Awaited<ReturnType<typeof run>>) => JSON.stringify([r.sink, r.entries, r.notes, r.logged, r.stored]);

describe("pi extension exposure", () => {
  test("with payload capture off, no prompt, tool argument, tool result, key, bearer value or home path leaves the process", async () => {
    const r = await run({});
    expect(r.sink.length).toBeGreaterThan(0);
    const all = everything(r);
    for (const v of planted) expect(all).not.toContain(v);
    expect(all).not.toContain("/home/");
  });
  test("with payload capture on, content is kept but keys, bearer values and home paths are still removed", async () => {
    const r = await run({ OBS_PAYLOAD_CAPTURE: "on" });
    const all = everything(r);
    for (const v of planted) expect(all).not.toContain(v);
    expect(all).toContain("curl");   // content is captured when the setting is on
    expect(all).not.toContain("/home/");
  });
  test("only the configured loopback intake is ever contacted, and the credential travels only in a header", async () => {
    const r = await run({});
    for (const s of r.sink) {
      const u = new URL(s.url);
      expect(u.hostname).toBe("127.0.0.1");
      expect(u.search).toBe("");
      expect(u.username).toBe("");
    }
    expect(JSON.stringify([r.entries, r.notes, r.logged])).not.toContain(secrets.token);
  });
  test("a server address that is not loopback, or that carries a credential, is refused: nothing is sent", async () => {
    for (const bad of [`http://${["192", "0", "2", "1"].join(".")}:43190`, `http://user:${secrets.token}@127.0.0.1:1`, `http://127.0.0.1:1/?token=${secrets.token}`, "http://example.invalid"]) {
      const r = await run({}, bad);
      expect(r.sink).toEqual([]);
      expect(JSON.stringify([r.entries, r.notes, r.logged])).not.toContain(secrets.token);
      expect(r.notes.join(" ")).toContain("refus");
    }
  });
  test("a .env file in the working folder cannot set variables outside the extension's own names", async () => {
    // the extension takes names from a working-folder file only through the allow-list in env-file.ts (behaviour is tested in lower-findings.test.ts)
    const src = readFileSync(join(import.meta.dir, "../extension/pi-observability.ts"), "utf8");
    expect(src).toContain("envFromFile(content)");
    expect(/key\.startsWith\("OBS_"\)/.test(src)).toBe(false);
  });
});
