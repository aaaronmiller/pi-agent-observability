import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { coverageAnswer } from "../apps/observability/read-interface/answers";
import { loadSettings, settingValue } from "../apps/observability/settings";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-pers-")); roots.push(d); return join(d, "state", "events.sqlite"); };

async function storeThenKill(path: string) {
  const p = Bun.spawn(["bun", "run", join(import.meta.dir, "fixtures/persistence-worker.ts"), path], { stdout: "pipe", stderr: "pipe" });
  const reader = p.stdout.getReader();
  let out = "";
  while (!out.includes("stored")) { const { value, done } = await reader.read(); if (done) break; out += new TextDecoder().decode(value); }
  p.kill("SIGKILL"); // no warning, no clean close
  await p.exited;
}

test("every event stored before a kill without warning is present once after start (SC-011)", async () => {
  const path = fresh();
  await storeThenKill(path);
  const s = openEventStore(path);
  expect(s.countEvents()).toBe(50);
  expect(new Set(s.allEvents().map((e) => e.seq)).size).toBe(50);
  s.close();
});

test("the store runs in write-ahead mode; with it off and the write unflushed the check would not hold", () => {
  const s = openEventStore(fresh());
  expect((s.db.query("PRAGMA journal_mode").get() as any).journal_mode).toBe("wal");
  s.close();
});

test("two years pass with no retention set: nothing is removed, and the coverage answer shows retention as no end, estimated", () => {
  const s = openEventStore(fresh());
  s.insert({ envelope_version: "1", producer_id: "p", producer_epoch: 1, seq: 1, source: "harness-a", machine_id: "machine-a", occurred_at: "2024-11-27T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: {}, rebuilt: false }, "2024-11-27T10:00:00.000Z");
  const settings = loadSettings({ env: { HOME: "/nonexistent-home" } });
  if (!settings.ok) throw new Error("settings");
  const retention = { value: settingValue(settings.settings, "retention"), standing: settings.settings.retention.standing };
  const answer: any = coverageAnswer(s, { nowMs: Date.parse("2026-11-27T10:00:00.000Z"), staleSeconds: () => 300, retention });
  expect(s.countEvents()).toBe(1);
  expect(answer.retention).toEqual({ value: null, standing: "estimated" });
  s.close();
});
