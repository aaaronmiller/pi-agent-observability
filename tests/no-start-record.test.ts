import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../extension/pi-observability";

const secrets = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/secrets.json"), "utf8"));
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

// made-up start material, built from parts
const KEY = ["s", "k-", "R".repeat(12), "y".repeat(12), "1357902468"].join("");
const SYSTEM_PROMPT = "You are a made-up assistant for the start check " + "alpha".repeat(5);
const CONTEXT_BODY = "context file body for the start check " + "beta".repeat(5);
const SKILL_BODY = "skill body for the start check " + "gamma".repeat(5);
const CUSTOM = "custom prompt for the start check " + "delta".repeat(5);

type Handler = (event: any, ctx: any) => Promise<void> | void;


async function start(): Promise<string> {
  const d = mkdtempSync(join(tmpdir(), "obs-start-")); roots.push(d);
  const sink: string[] = [];
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    if (new URL(req.url).pathname === "/health") return new Response("ok");
    sink.push(await req.text());
    return Response.json({ accepted: 1 });
  } });
  const handlers = new Map<string, Handler>();
  const saved: Record<string, string | undefined> = {};
  const all = { OBS_LOCAL_STATE: join(d, "state"), OBS_SERVER_URL: `http://127.0.0.1:${srv.port}`, OBS_AUTH_TOKEN: secrets.token, OBS_PAYLOAD_CAPTURE: "on", MADE_UP_START_KEY: KEY };
  for (const [k, v] of Object.entries(all)) { saved[k] = process.env[k]; process.env[k] = v; }
  const pi: any = { registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {}, on: (n: string, h: Handler) => handlers.set(n, h), version: "1.0.0" };
  try {
    extension(pi);
    const ctx = { cwd: join(d, "work"), sessionManager: { getSessionId: () => "session-start", getSessionFile: () => undefined }, model: { provider: "provider-a", id: "model-a" }, ui: { notify: () => {} } };
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    await handlers.get("before_agent_start")?.({
      prompt: "hello", systemPrompt: SYSTEM_PROMPT,
      systemPromptOptions: { customPrompt: CUSTOM, contextFiles: [{ path: "AGENTS.md", content: CONTEXT_BODY }], skills: [{ name: "s1", description: "d", filePath: "/x/SKILL.md", baseDir: "/x", content: SKILL_BODY }], selectedTools: ["read"] },
    }, ctx);
    await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
    await Bun.sleep(300);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    srv.stop(true);
  }
  let stored = "";
  try { const b = join(d, "state", "capture-buffer"); for (const f of readdirSync(b)) stored += readFileSync(join(b, f), "utf8"); } catch { /* no buffer */ }
  return JSON.stringify([sink, stored]);
}

test("a session start sends no start record: no key value, system prompt, context file, skill body or their digests", async () => {
  const all = await start();
  expect(all.length).toBeGreaterThan(50); // events were sent
  for (const v of [KEY, SYSTEM_PROMPT, CONTEXT_BODY, SKILL_BODY, CUSTOM]) {
    expect(all).not.toContain(v);
    expect(all).not.toContain(sha(v));
  }
  expect(all).not.toContain("system_prompt");
  expect(all).not.toContain("context_files");
});
