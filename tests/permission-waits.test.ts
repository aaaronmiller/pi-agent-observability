// Build list B3 (2026-12-16): Claude Code's PermissionRequest and Notification hooks reach the store as `gate` events, so a review
// page can list the sessions that wait on their operator. Run against a throwaway store: the real server on another port, with a
// temporary token and a temporary data folder.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitKindOf } from "../adapters/claude-code";
import { toEnvelopeForm } from "../adapters/shared/envelope-form";
import { ADAPTER_TYPES, EVENT_NAMES, LEGACY_TYPES } from "../shared/vocabulary";
import { drainerGone, startStore, until } from "./harness";

const dir = mkdtempSync(join(tmpdir(), "obs-waits-"));
const hook = join(import.meta.dir, "..", "adapters/claude-code.ts");
const fixture = (name: string) => join(import.meta.dir, "fixtures/hooks", name);
let store: Awaited<ReturnType<typeof startStore>>;

beforeAll(async () => { store = await startStore(dir, { OBS_DRAIN_LINGER_MS: "500" }); }, 60_000);
afterAll(async () => { await store?.stop(); rmSync(dir, { recursive: true, force: true }); });

async function runHook(name: string, extra: Record<string, string> = {}) {
  const p = Bun.spawn(["bun", "run", hook], { stdin: Bun.file(fixture(name)), stdout: "pipe", stderr: "pipe", env: { ...store.env, ...extra } });
  const [code, out] = await Promise.all([p.exited, new Response(p.stdout).text()]);
  return { code, out };
}

test("the two new event types are in the vocabulary as gate events and leave the sixteen older types as they were", () => {
  expect(Object.keys(LEGACY_TYPES).length).toBe(16);
  const known = new Map(EVENT_NAMES.map((e) => [e.name, e.kind]));
  for (const [type, row] of Object.entries(ADAPTER_TYPES)) {
    expect(row.kind).toBe("gate");
    expect(known.get(row.name)).toBe("gate");
    const out: any = toEnvelopeForm({ type, ts: "2026-12-16T10:00:00.000Z", session_id: "s1", seq: 1, payload: {} }, "claude-code");
    expect({ kind: out.kind, name: out.name }).toEqual({ kind: "gate", name: row.name });
  }
});

test("a notice is a wait only when it says the session waits on its operator", () => {
  expect(waitKindOf("permission_prompt", "")).toBe("permission");
  expect(waitKindOf("idle_prompt", "")).toBe("idle");
  expect(waitKindOf("elicitation_dialog", "")).toBe("input");
  expect(waitKindOf("auth_success", "Claude needs your permission to use Bash")).toBeNull(); // a stated type wins over the words
  expect(waitKindOf("", "Claude needs your permission to use Write")).toBe("permission");
  expect(waitKindOf("", "Claude is waiting for your input")).toBe("idle");
  expect(waitKindOf("", "something else")).toBeNull();
});

test("a permission prompt and the notices that a session waits reach the store as gate events; other notices do not", async () => {
  for (const f of ["claude-permission-request.json", "claude-notification-permission.json", "claude-notification-idle.json", "claude-notification-untyped.json", "claude-notification-auth.json"]) {
    const r = await runHook(f);
    expect(r.code).toBe(0);
    expect(r.out).toBe(""); // nothing on stdout: a PermissionRequest hook that prints would be read as a decision
  }
  await until(async () => (await store.events("limit=100")).filter((e) => e.session_id === "cc-permission-0001").length >= 5, 30_000);
  const gates = await store.events("kind=gate&limit=100");
  expect(gates.map((e) => e.name).sort()).toEqual(["operator.wait", "operator.wait", "operator.wait", "permission.request"]);

  const asked = gates.find((e) => e.name === "permission.request")!;
  expect(asked).toMatchObject({ kind: "gate", harness: "claude-code", session_id: "cc-permission-0001" });
  expect(asked.payload).toMatchObject({ wait_kind: "permission", tool_name: "Bash", permission_mode: "default", suggestions: 1, payload_captured: false });
  expect(asked.payload.args).toBeUndefined(); // what the tool was asked to do is content: it stays out unless payload capture is on

  const waits = gates.filter((e) => e.name === "operator.wait").map((e) => `${e.payload.wait_kind}:${e.payload.notification_type}`).sort();
  expect(waits).toEqual(["idle:idle_prompt", "permission:permission_prompt", "permission:unstated"]);

  // Payload capture is off here: the notice's title and message are free text from the harness and must not reach the store (commit review, 2026-12-16).
  for (const w of gates.filter((e) => e.name === "operator.wait")) {
    expect(w.payload.title).toBeUndefined();
    expect(w.payload.message).toBeUndefined();
    expect(w.payload.payload_captured).toBe(false);
    expect(JSON.stringify(w)).not.toMatch(/Permission needed|needs your permission|waiting for your input/);
  }

  const all = (await store.events("limit=100")).filter((e) => e.session_id === "cc-permission-0001");
  expect(all.filter((e) => e.name === "tool.start").length).toBe(0); // a permission prompt is not a tool start (it used to fall through to one)
  const plain = all.filter((e) => e.name === "custom.event");
  expect(plain.length).toBe(1);
  expect(plain[0]).toMatchObject({ kind: "discovery", payload: { custom_type: "notification", notification_type: "auth_success" } });
  expect(JSON.stringify(plain[0])).not.toContain("Signed in");
  expect(JSON.stringify(all)).not.toMatch(/Permission needed|needs your permission|waiting for your input|rm -rf/);
  await drainerGone(dir);
}, 120_000);

test("with payload capture on, the permission prompt carries what was asked, redacted and cut like any tool call", async () => {
  const r = await runHook("claude-permission-request.json", { OBS_PAYLOAD_CAPTURE: "on" });
  expect(r.code).toBe(0);
  await until(async () => (await store.events("kind=gate&limit=100")).filter((e) => e.name === "permission.request").length >= 2, 30_000);
  const withArgs = (await store.events("kind=gate&limit=100")).filter((e) => e.name === "permission.request" && e.payload.args);
  expect(withArgs.length).toBe(1);
  expect(withArgs[0].payload.args.command).toBe("rm -rf node_modules");
  await drainerGone(dir);
}, 120_000);

test("stripContent drops a notice's title and message when capture is off, and envelope form applies it to operator_wait", () => {
  const out: any = toEnvelopeForm({ type: "operator_wait", ts: "2026-12-16T10:00:00.000Z", session_id: "s1", seq: 1,
    payload: { wait_kind: "permission", notification_type: "permission_prompt", title: "Permission needed for /secret/path", message: "Claude needs your permission to read notes" } }, "claude-code");
  expect(out.payload).toEqual({ wait_kind: "permission", notification_type: "permission_prompt", payload_captured: false });
});
