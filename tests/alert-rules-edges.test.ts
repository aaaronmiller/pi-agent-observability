import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { WatchdogRunner } from "../apps/observability/watchdog/runner";
import { edgeRules } from "../apps/observability/watchdog/rules";
import type { ProjectsFeeds } from "../apps/observability/readers/projects";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const NOW = Date.parse("2026-11-27T10:10:00.000Z");
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-er-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
const feeds = (f: Partial<ProjectsFeeds>): ProjectsFeeds => ({ budgets: () => [], tasks: () => [], ...f });
const run = (f: ProjectsFeeds) => { const s = fresh(); new WatchdogRunner(s, edgeRules(f, { staleAgeSeconds: 300 }), () => NOW).tick(); return s.alerts(); };
const fresh_at = "2026-11-27T10:09:00.000Z";

describe("budget_below_reserve", () => {
  test("a budget below its reserve raises an alert naming the task; a reading at the reserve raises none", () => {
    const a = run(feeds({ budgets: () => [{ task_id: "task-1", left: 4, reserve: 5, read_at: fresh_at }] }));
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ rule: "budget_below_reserve" });
    expect(a[0].subject).toContain("task-1");
    expect(run(feeds({ budgets: () => [{ task_id: "task-1", left: 5, reserve: 5, read_at: fresh_at }] }))).toEqual([]);
  });
  test("a stale budget reading gives an alert that says the reading is stale", () => {
    const a = run(feeds({ budgets: () => [{ task_id: "task-1", left: 9, reserve: 5, read_at: "2026-11-27T09:00:00.000Z" }] }));
    expect(a).toHaveLength(1);
    expect(a[0].subject).toContain("stale");
  });
  test("with the feed unavailable the rule raises nothing", () => {
    expect(run(feeds({ budgets: () => { throw new Error("not published"); } }))).toEqual([]);
  });
});

describe("work_parked_or_uncertain", () => {
  test("a parked or outcome-uncertain task raises an alert naming the task; a running task raises none", () => {
    const a = run(feeds({ tasks: () => [{ task_id: "task-2", state: "parked", set_at: fresh_at }, { task_id: "task-3", state: "outcome_uncertain", set_at: fresh_at }, { task_id: "task-4", state: "running", set_at: fresh_at }] }));
    expect(a.map((x) => x.subject).sort()).toEqual(["task-2", "task-3"]);
    expect(a.every((x) => x.rule === "work_parked_or_uncertain")).toBe(true);
  });
});
