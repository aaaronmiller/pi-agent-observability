import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { readGateway } from "../apps/observability/readers/gateway";
import { attemptJoins, attachAttempts, callRows } from "../apps/observability/readers/call-join";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const receipts = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/harness/receipts.json"), "utf8"));
const now = () => "2026-11-27T10:01:00.000Z";
const gw = (id: string) => ({ call_id: id, served_model: "model-a", provider: "provider-a", status: "ok", latency_ms: 1, tokens: { input: 1, output: 1 }, cost: 0, at: "2026-11-27T10:00:00.000Z" });
function rowsFor(ids: string[]) {
  const d = mkdtempSync(join(tmpdir(), "obs-aj-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  readGateway(s, { read: () => ids.map(gw) }, now);
  return callRows(s, now);
}

describe("attempt join", () => {
  test("two routes and one retried call give three distinct records joined to the task", () => {
    const j = attemptJoins(receipts.two_routes_one_retry, now);
    expect(j).toHaveLength(3);
    expect(new Set(j.map((x) => `${x.route_index}/${x.retry_index}`)).size).toBe(3);
    expect(j.every((x) => x.task_id === "task-1" && x.join_state === "joined")).toBe(true);
    const rows = attachAttempts(rowsFor(["c-1", "c-2", "c-3"]), j);
    expect(rows.map((r) => r.task_id)).toEqual(["task-1", "task-1", "task-1"]);
    expect(rows.every((r) => r.attempt_id === "attempt-1")).toBe(true);
  });
  test("an attempt with no task is missing and shows its evidence", () => {
    const [j] = attemptJoins(receipts.no_task, now);
    expect(j.join_state).toBe("missing");
    expect(j.evidence).toContain("task_id");
  });
  test("an attempt with two candidate tasks is ambiguous", () => {
    const j = attemptJoins(receipts.two_tasks, now);
    expect(j).toHaveLength(1);
    expect(j[0].join_state).toBe("ambiguous");
    expect(j[0].evidence).toContain("task-2");
    expect(j[0].evidence).toContain("task-3");
    expect(j[0].task_id).toBeNull();
  });
  test("pool and role version read unavailable with the reason that the receipt fields are a proposal", () => {
    const [j] = attemptJoins(receipts.two_routes_one_retry, now);
    expect(j.pool.state).toBe("unavailable");
    expect(j.role_version.state).toBe("unavailable");
    expect(JSON.stringify(j.pool)).toContain("proposal");
  });
});
