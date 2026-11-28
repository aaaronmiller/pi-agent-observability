import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateEvent } from "../shared/envelope";
import { ObsClient } from "../adapters/shared/obs-client";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fx = (n: string) => join(import.meta.dir, "fixtures/hooks", n);

/** Runs one adapter on one fixture hook input against a local receiver; returns the events it sent. */
async function drive(adapter: string, fixture: string, env: Record<string, string> = {}, args: string[] = [], viaStdin = true) {
  const home = mkdtempSync(join(tmpdir(), "obs-ad-")); roots.push(home);
  const got: any[] = [];
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { const b = JSON.parse(await req.text()); got.push(...(Array.isArray(b) ? b : [b])); return Response.json({ accepted: got.length }); } });
  try {
    const p = Bun.spawn(["bun", "run", join(import.meta.dir, "..", adapter), ...args], {
      stdin: viaStdin ? Bun.file(fx(fixture)) : "ignore", stdout: "pipe", stderr: "pipe",
      env: { PATH: process.env.PATH!, HOME: home, OBS_LOCAL_STATE: join(home, "state"), OBS_SERVER_URL: `http://127.0.0.1:${srv.port}`, OBS_HOOK_SEND_DEADLINE_MS: "10000", ...env },
    });
    await p.exited;
  } finally { srv.stop(true); }
  return got;
}

describe("adapters send the versioned envelope", () => {
  test("claude code adapter: every event passes the validator and names producer, epoch, sequence and machine", async () => {
    const evs = await drive("adapters/claude-code.ts", "claude-session-start.json");
    expect(evs.length).toBeGreaterThan(0);
    for (const e of evs) {
      const v = validateEvent(e);
      expect(v.ok).toBe(true);
      expect(typeof e.producer_epoch).toBe("number");
      expect(Number.isInteger(e.seq)).toBe(true);
      expect(typeof e.machine_id).toBe("string");
    }
  });
  test("session start carries session_class: unavailable when the input does not say, headless when it does", async () => {
    const a = (await drive("adapters/claude-code.ts", "claude-session-start.json")).find((e) => e.name === "session.start");
    expect(a.payload.session_class).toBe("unavailable");
    const b = (await drive("adapters/claude-code.ts", "claude-session-start-headless.json")).find((e) => e.name === "session.start");
    expect(b.payload.session_class).toBe("headless");
  });
  test("a tool result becomes tool.end with a tool_outcome", async () => {
    const e = (await drive("adapters/claude-code.ts", "claude-tool.json")).find((x) => x.name === "tool.end");
    expect(e).toBeDefined();
    expect(["succeeded", "failed", "unknown"]).toContain(e.payload.tool_outcome);
  });
  test("hermes adapter: events pass the validator; the session start states the class its input gives", async () => {
    const evs = await drive("adapters/hermes.ts", "hermes-session-start.json", { HERMES_HOOK_EVENT: "on_session_start" });
    const start = evs.find((e) => e.name === "session.start");
    expect(start).toBeDefined();
    for (const e of evs) expect(validateEvent(e).ok).toBe(true);
    expect(start.payload.session_class).toBe("operator");
  });
  test("codex adapter: a turn's events pass the validator and name producer, epoch, sequence and machine", async () => {
    const body = readFileSync(fx("codex-turn.json"), "utf8");
    const evs = await drive("adapters/codex.ts", "codex-turn.json", { CODEX_HOME: join(tmpdir(), "no-codex-home") }, [body], false);
    expect(evs.length).toBeGreaterThan(0);
    for (const e of evs) { expect(validateEvent(e).ok).toBe(true); expect(e.machine_id.length).toBeGreaterThan(0); expect(Number.isInteger(e.seq)).toBe(true); }
  });
  test("the shared client sends the same form for codex, hermes and the pi extension", () => {
    const c = new ObsClient({ session_id: "s", cwd: "/w", pool: "codex-cli", tags: [] });
    const sent = c.toWire(c.emit("turn_end", { turn_index: 0 }));
    expect(validateEvent(sent).ok).toBe(true);
    expect(readFileSync(join(import.meta.dir, "../extension/pi-observability.ts"), "utf8")).toContain("toEnvelopeForm");
  });
});
