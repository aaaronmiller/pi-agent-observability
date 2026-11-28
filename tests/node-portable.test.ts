// Finding 1: pi loads the extension on node, not Bun. No Bun-only API may sit on any path the extension loads.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ProducerState, SeqSource } from "../adapters/shared/producer-state";
import { testEnv } from "./harness";

const ROOT = join(import.meta.dir, "..");
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "obs-portable-")); roots.push(d); return d; };

/** Every local file the extension imports, followed through their own imports. */
function importedFiles(entry: string): string[] {
  const seen = new Set<string>();
  const todo = [entry];
  while (todo.length) {
    const f = todo.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']*)["']/g)) {
      const base = resolve(dirname(f), m[1]);
      const cands = [base, `${base}.ts`, base.replace(/\.js$/, ".ts")];
      const hit = cands.find((c) => existsSync(c) && c.endsWith(".ts"));
      if (hit) todo.push(hit);
    }
  }
  return [...seen];
}
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("no file the extension imports uses a Bun-only API", () => {
  const files = importedFiles(join(ROOT, "extension", "pi-observability.ts"));
  expect(files.length).toBeGreaterThan(8);
  const bad = files.filter((f) => /\bBun\s*\./.test(stripComments(readFileSync(f, "utf8"))) || /from\s+["']bun(:\w+)?["']/.test(readFileSync(f, "utf8")));
  expect(bad.map((f) => f.slice(ROOT.length))).toEqual([]);
});

test("the source scan can fail: a file with a Bun call is caught by the same pattern", () => {
  expect(/\bBun\s*\./.test(stripComments("function f() { Bun.sleepSync(5); }"))).toBe(true);
}, 60_000);

test("a busy lock waits and fails with the lock message under plain node, not with a missing Bun", () => {
  const node = Bun.spawnSync(["node", "--version"]);
  if (node.exitCode !== 0) { console.warn("skipped: node is not installed"); return; }
  const d = tmp();
  const r = Bun.spawnSync(["node", join(import.meta.dir, "fixtures", "lock-busy-under-node.mjs"), join(ROOT, "extension", "node_modules", "jiti"), join(ROOT, "adapters", "shared", "safe-fs.ts"), d], { env: testEnv(d), cwd: d, stdout: "pipe", stderr: "pipe" });
  expect(r.stderr.toString()).not.toMatch(/Bun is not defined/);
  expect(r.stdout.toString().trim()).toBe("state lock busy");
}, 30000);

test("the sequence source recovers after a transient failure instead of falling back for good", () => {
  const d = join(tmp(), "state");
  const real = new ProducerState(d);
  let fail = 0;
  const flaky = Object.assign(Object.create(real), {
    reserve: (id: string, n: number) => { if (fail > 0) { fail--; throw new Error("state lock busy"); } return real.reserve(id, n); },
  }) as ProducerState;
  const s = new SeqSource("pi-extension", flaky, 1); // a block of one: every number asks the saved state
  const first = s.next();
  expect(first).toBeLessThan(1000);
  fail = 1;
  const during = s.next(); // the clock stands in once
  expect(during).toBeGreaterThan(1e12);
  expect(s.degraded).toBe(true);
  const after = s.next();
  expect(after).toBeLessThan(1000);
  expect(s.degraded).toBe(false);
});
