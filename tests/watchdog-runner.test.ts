import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { WatchdogRunner, type Rule } from "../apps/observability/watchdog/runner";

const roots: string[] = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-wd-")); roots.push(d); return openEventStore(join(d, "state", "events.sqlite")); };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

describe("watchdog runner", () => {
  test("a firing rule writes one pending alert and one risk event", () => {
    const s = fresh();
    let t = Date.parse("2026-11-27T10:00:00Z");
    const rule: Rule = { name: "agent_silent", evaluate: () => [{ subject: "session-1" }] };
    const w = new WatchdogRunner(s, [rule], () => t);
    w.tick();
    expect(s.alerts()).toHaveLength(1);
    expect(s.alerts()[0]).toMatchObject({ rule: "agent_silent", subject: "session-1", delivery_state: "pending", delivered_at: null });
    expect(s.allEvents().filter((e) => e.kind === "risk" && e.name === "alert.raised")).toHaveLength(1);
  });
  test("a rule that keeps firing for one subject raises no second open alert", () => {
    const s = fresh();
    let t = Date.parse("2026-11-27T10:00:00Z");
    const w = new WatchdogRunner(s, [{ name: "agent_silent", evaluate: () => [{ subject: "session-1" }] }], () => t);
    w.tick(); t += 60_000; w.tick(); t += 60_000; w.tick();
    expect(s.alerts()).toHaveLength(1);
  });
  test("two subjects give two alerts; a rule that stops firing closes its alert and may raise again", () => {
    const s = fresh();
    let t = Date.parse("2026-11-27T10:00:00Z");
    let on = true;
    const w = new WatchdogRunner(s, [{ name: "source_silent", evaluate: () => (on ? [{ subject: "a" }, { subject: "b" }] : []) }], () => t);
    w.tick(); expect(s.alerts()).toHaveLength(2);
    on = false; t += 1000; w.tick();
    on = true; t += 1000; w.tick();
    expect(s.alerts()).toHaveLength(4);
  });
  test("a rule that throws does not stop the others", () => {
    const s = fresh();
    const w = new WatchdogRunner(s, [{ name: "agent_failed", evaluate: () => { throw new Error("boom"); } }, { name: "agent_silent", evaluate: () => [{ subject: "x" }] }], () => 0);
    w.tick();
    expect(s.alerts().map((a) => a.rule)).toEqual(["agent_silent"]);
  });
  test("start runs on a timer inside the process and stop clears it", () => {
    const s = fresh();
    const w = new WatchdogRunner(s, [], () => 0);
    w.start(1_000_000); w.stop();
    expect(w.running).toBe(false);
  });
});
