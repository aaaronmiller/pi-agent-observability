import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { healthAnswer, partVersions, PARTS } from "../apps/observability/versions";

const FIX = join(import.meta.dir, "fixtures/parts");
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const copy = () => { const d = mkdtempSync(join(tmpdir(), "obs-parts-")); roots.push(d); cpSync(FIX, d, { recursive: true }); return d; };

test("the version answer returns five versions; changing one part's file moves only that part", () => {
  const d = copy();
  expect(PARTS).toEqual(["telemetry", "views", "events", "reporting", "evaluation"]);
  const before = partVersions({ root: d });
  expect(before).toEqual({ telemetry: "0.3.0", views: "0.2.0", events: "0.1.0", reporting: "0.4.0", evaluation: "0.5.0" });
  writeFileSync(join(d, "events", "VERSION"), "0.2.0\n");
  const after = partVersions({ root: d });
  expect(after).toEqual({ ...before, events: "0.2.0" });
});

test("a part whose folder is missing answers absent, never a made-up version", () => {
  const d = copy();
  rmSync(join(d, "views"), { recursive: true });
  expect(partVersions({ root: d }).views).toBe("absent");
});

test("running before the parts share one repository: events with its own version, the other four absent", () => {
  const own = join(import.meta.dir, "..", "apps/observability/VERSION");
  const v = partVersions({ root: null, eventsFile: own });
  expect(v.events).toMatch(/^\d+\.\d+\.\d+$/);
  expect(Object.entries(v).filter(([, x]) => x === "absent").map(([k]) => k).sort()).toEqual(["evaluation", "reporting", "telemetry", "views"]);
});

test("the health answer carries the part versions and no token, path or secret", () => {
  const d = copy();
  const body = JSON.stringify(healthAnswer({ root: d }, { uptime_s: 3, events_total: 1 }));
  expect(body).toContain('"events":"0.1.0"');
  expect(body).not.toContain(d);
  expect(body.toLowerCase()).not.toMatch(/token|secret|password|\/home\//);
});

import { createReadService } from "../apps/observability/read-interface/service";
test("the read interface answers the versions question", async () => {
  const d = copy();
  const svc = createReadService({ store: () => { throw new Error("not needed"); }, token: "t", partsRoot: d });
  const res: any = await svc.handle(new Request("http://127.0.0.1/read/versions", { headers: { Host: "127.0.0.1", Authorization: "Bearer t" } })).json();
  expect(res.parts.events).toBe("0.1.0");
});
