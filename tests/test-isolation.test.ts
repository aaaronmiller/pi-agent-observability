// Finding 8: no test may reach the operator's real store, and the store modules refuse any path outside the guard folder.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore, createDb } from "../apps/observability/db";

const ROOT = join(import.meta.dir, "..");
const saved = process.env.OBS_TEST_GUARD;
afterEach(() => { if (saved === undefined) delete process.env.OBS_TEST_GUARD; else process.env.OBS_TEST_GUARD = saved; });

test("with a guard folder named, a store path outside it throws, one inside opens", () => {
  const inside = mkdtempSync(join(tmpdir(), "obs-guard-in-"));
  const outside = mkdtempSync(join(tmpdir(), "obs-guard-out-"));
  try {
    process.env.OBS_TEST_GUARD = inside;
    expect(() => openEventStore(join(outside, "state", "events.sqlite"))).toThrow(/outside/);
    expect(() => createDb(join(outside, "obs.db"))).toThrow(/outside/);
    expect(() => openEventStore(join(inside, "state", "events.sqlite"))).not.toThrow();
    // a path that climbs out of the guard folder by dots is outside too
    expect(() => openEventStore(join(inside, "..", "x", "events.sqlite"))).toThrow(/outside/);
  } finally { rmSync(inside, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

function testFiles(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === ".git") continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) testFiles(p, out);
    else if (n.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

test("a test that spawns or imports the server uses the shared temporary-environment helper", () => {
  const bad: string[] = [];
  for (const f of testFiles(ROOT)) {
    if (f.endsWith("test-isolation.test.ts")) continue;
    const src = readFileSync(f, "utf8");
    if (/spawn[^\n]*observability\/server\.ts|(^|\n)\s*import [^\n]*from [^\n]*(views-server|observability\/server)|import\([^)]*(views-server|observability\/server)/.test(src) && !/from ["']\.\.?\/(tests\/)?harness(\.ts)?["']/.test(src)) bad.push(f.slice(ROOT.length + 1));
  }
  expect(bad).toEqual([]);
});

test("the shared helper puts every store and state variable under one folder", async () => {
  const { testEnv } = await import("./harness");
  const d = mkdtempSync(join(tmpdir(), "obs-harness-"));
  try {
    const env = testEnv(d);
    for (const k of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "OBS_EVENT_STORE", "OBS_DB_PATH", "OBS_PROJECTS_PATH", "OBS_LOCAL_STATE", "OBS_TEST_GUARD", "TMPDIR"]) {
      expect(env[k], k).toBeTruthy();
      expect(env[k].startsWith(d), k).toBe(true);
    }
  } finally { rmSync(d, { recursive: true, force: true }); }
});
