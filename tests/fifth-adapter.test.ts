import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { toEnvelopeForm } from "../adapters/shared/envelope-form";
import { resumeCommandsFor } from "../adapters/registry";
import { registerFifth } from "./fixtures/adapters/fifth-harness";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const root = join(import.meta.dir, "..");
const files = (dir: string) => Bun.spawnSync(["git", "ls-files", dir], { cwd: root }).stdout.toString().split("\n").filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f) && !f.includes("/public/"));

describe("a fifth adapter", () => {
  test("is stored and read like the others, with no change to the store or its readers", () => {
    const legacy = registerFifth();
    const d = mkdtempSync(join(tmpdir(), "obs-fifth-")); roots.push(d);
    const store = openEventStore(join(d, "state", "events.sqlite"));
    expect(ingestBatch(store, [toEnvelopeForm(legacy as any, "fifth-harness")], { now: () => "2026-11-27T10:00:01.000Z" }).accepted).toBe(1);
    expect(store.eventsOfSession("session-fifth")).toHaveLength(1);
    expect(resumeCommandsFor({ sid: "session-fifth", pool: "fifth-pool", agentName: "x" })).toEqual(["fifth resume session-fifth"]);
  });
  test("no harness name appears in the store, its readers or the shared code", () => {
    const hits: string[] = [];
    for (const f of [...files("apps/observability"), ...files("shared")]) {
      if (/(claude|codex|hermes)/i.test(readFileSync(join(root, f), "utf8"))) hits.push(f);
    }
    expect(hits).toEqual([]);
  });
});
