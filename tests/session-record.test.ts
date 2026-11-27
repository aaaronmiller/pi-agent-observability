import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveSession, openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { toEnvelopeForm } from "../adapters/shared/envelope-form";
import { ProjectIdentity } from "../adapters/shared/project-identity";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "obs-sr-")); roots.push(d); return d; };
const FOLDER_A = join("/", "work", "fixture-folder-a");
const FOLDER_B = join("/", "work", "fixture-folder-b");

function withState<T>(state: string, f: () => T): T {
  const old = process.env.OBS_LOCAL_STATE; process.env.OBS_LOCAL_STATE = state;
  try { return f(); } finally { if (old === undefined) delete process.env.OBS_LOCAL_STATE; else process.env.OBS_LOCAL_STATE = old; }
}
let n = 0;
const legacy = (session: string, cwd: string, type: string, payload: any, ts: string) => ({ type, ts, session_id: session, cwd, seq: ++n, payload, producer_id: "p", producer_epoch: 1, machine_id: "machine-a" });

test("a fixture session gives a shared row with the fixture values and no path; the folder is only in local state", () => {
  const state = join(dir(), "state");
  const store = openEventStore(join(dir(), "store", "events.sqlite"));
  const wire = withState(state, () => [
    toEnvelopeForm(legacy("s1", FOLDER_A, "session_start", { reason: "startup", cwd: FOLDER_A, previous_session_file: join(FOLDER_A, "old.jsonl"), model: "model-a", provider: "provider-a", effort: "high" }, "2026-11-27T10:00:00.000Z"), "harness-a"),
    toEnvelopeForm(legacy("s1", FOLDER_A, "session_shutdown", { reason: "quit" }, "2026-11-27T10:30:00.000Z"), "harness-a"),
  ]);
  expect(ingestBatch(store, wire).accepted).toBe(2);
  const row = deriveSession(store.allEvents(), "s1")!;
  expect(row).toMatchObject({ session_id: "s1", harness: "harness-a", machine_id: "machine-a", model: "model-a", provider: "provider-a", effort: "high", started_at: "2026-11-27T10:00:00.000Z", ended_at: "2026-11-27T10:30:00.000Z" });
  expect(row.project_id).toMatch(/^project-[0-9a-f]{10}$/);
  expect(JSON.stringify([row, store.allEvents()])).not.toContain("fixture-folder");
  const local = new ProjectIdentity(state);
  expect(local.folderOf("s1")).toBe(FOLDER_A);
  expect(statSync(join(state, "session-folders.json")).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(state, "session-folders.json"), "utf8")).toContain(FOLDER_A);
  store.close();
});

test("two sessions of one harness in two folders keep their own folder locally and their own project identity in the store", () => {
  const state = join(dir(), "state");
  const store = openEventStore(join(dir(), "store", "events.sqlite"));
  const wire = withState(state, () => [
    toEnvelopeForm(legacy("s-a", FOLDER_A, "session_start", { reason: "startup" }, "2026-11-27T10:00:00.000Z"), "harness-a"),
    toEnvelopeForm(legacy("s-b", FOLDER_B, "session_start", { reason: "startup" }, "2026-11-27T10:00:01.000Z"), "harness-a"),
    toEnvelopeForm(legacy("s-a2", FOLDER_A, "session_start", { reason: "startup" }, "2026-11-27T10:00:02.000Z"), "harness-a"),
  ]);
  ingestBatch(store, wire);
  const a = deriveSession(store.allEvents(), "s-a")!, b = deriveSession(store.allEvents(), "s-b")!, a2 = deriveSession(store.allEvents(), "s-a2")!;
  expect(a.project_id).not.toBe(b.project_id);
  expect(a2.project_id).toBe(a.project_id); // the same folder is the same identity
  const local = new ProjectIdentity(state);
  expect(local.folderOf("s-a")).toBe(FOLDER_A);
  expect(local.folderOf("s-b")).toBe(FOLDER_B);
  store.close();
});

test("a session with no event reads as not found, and fields nobody reported are unavailable, not empty", () => {
  const store = openEventStore(join(dir(), "store", "events.sqlite"));
  expect(deriveSession(store.allEvents(), "none")).toBeNull();
  ingestBatch(store, [toEnvelopeForm(legacy("s-x", "", "turn_start", {}, "2026-11-27T10:00:00.000Z"), "harness-a")]);
  const r = deriveSession(store.allEvents(), "s-x")!;
  expect(r).toMatchObject({ model: "unavailable", provider: "unavailable", effort: "unavailable", project_id: "unavailable", ended_at: "unavailable" });
  expect(r.locator).toMatch(/^harness-a:s-x#\d+$/);
  store.close();
});
