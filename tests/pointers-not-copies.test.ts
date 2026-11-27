import { afterAll, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { contentByLocator, jsonlLogResolver } from "../apps/observability/read-interface/answers";
import { toEnvelopeForm } from "../adapters/shared/envelope-form";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const FIXTURE = join(import.meta.dir, "fixtures/sessions/session-a.jsonl");
const TEXTS = ["fixture prompt text one", "fixture reply text two", "fixture thinking text three", "fixture tool argument four", "fixture tool result five", "fixture system prompt six", "fixture skill body seven"];
let n = 0;
const L = (type: string, payload: any, at: string) => ({ type, ts: at, session_id: "s1", seq: ++n, payload, producer_id: "p", producer_epoch: 1, machine_id: "machine-a" });

test("the store holds events and a locator to the session's own log, none of its text; content is read through the locator and is unavailable once the log is removed", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-ptr-")); roots.push(d);
  const dbPath = join(d, "state", "events.sqlite");
  const s = openEventStore(dbPath);
  const wire = [
    L("user_message", { text: TEXTS[0] }, "2026-11-27T10:00:00.000Z"),
    L("assistant_message", { text: TEXTS[1], thinking: TEXTS[2], usage: { input: 1, output: 2 } }, "2026-11-27T10:00:01.000Z"),
    L("tool_call", { tool_call_id: "c1", tool_name: "bash", args: TEXTS[3] }, "2026-11-27T10:00:02.000Z"),
    L("tool_result", { tool_call_id: "c1", tool_name: "bash", content_text: TEXTS[4], is_error: false }, "2026-11-27T10:00:03.000Z"),
    L("agent_start", { prompt: "x", system_prompt: TEXTS[5], system_prompt_options: { skills: [{ content: TEXTS[6] }] } }, "2026-11-27T10:00:04.000Z"),
  ].map((e) => toEnvelopeForm(e, "harness-a"));
  expect(ingestBatch(s, wire).accepted).toBe(5);
  for (const e of s.allEvents()) expect(e.locator).toBe(`harness-a:s1#${e.seq}`);
  s.close();
  const file = readFileSync(dbPath).toString("latin1") + (() => { try { return readFileSync(dbPath + "-wal").toString("latin1"); } catch { return ""; } })();
  for (const t of TEXTS) expect(file).not.toContain(t);

  // content through the locator, read from the fixture log; here position 1 is the first line of the log
  const log = join(d, "session-a.jsonl");
  copyFileSync(FIXTURE, log);
  const resolver = jsonlLogResolver(() => log, 1);
  const got = contentByLocator("harness-a:s1#2", resolver, "2026-11-27T11:00:00.000Z");
  expect(got).toMatchObject({ state: "observed" });
  expect(String(got.value)).toContain("fixture reply text two");
  rmSync(log);
  expect(contentByLocator("harness-a:s1#2", resolver, "2026-11-27T11:00:00.000Z")).toMatchObject({ state: "unavailable", value: null });
});

test("a locator that is not of the form is unavailable, never a guess", () => {
  const r = contentByLocator("not a locator", () => "x", "2026-11-27T11:00:00.000Z");
  expect(r).toMatchObject({ state: "unavailable", value: null });
});
