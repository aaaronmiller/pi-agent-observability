// Review 4, finding 8 (held H-45): a transcript or rollout is opened with no link followed, without blocking, as a regular file only, and read through a bounded window.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTailNoFollow } from "../adapters/shared/safe-fs";
import { readRolloutTail } from "../adapters/codex";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "obs-tr-")); roots.push(d); return d; };
const fifo = (path: string) => { const r = Bun.spawnSync(["mkfifo", path]); if (r.exitCode !== 0) throw new Error("mkfifo failed"); };
const run = (code: string, cwd: string) => Bun.spawnSync(["bun", "-e", code], { cwd, stdout: "pipe", stderr: "pipe", timeout: 10_000, killSignal: "SIGKILL" });

test("a FIFO in place of the transcript or rollout is refused at once, not waited on", () => {
  const d = tmp();
  fifo(join(d, "t.jsonl"));
  const root = join(import.meta.dir, "..");
  const r = run(`
    import { readRolloutTail } from ${JSON.stringify(join(root, "adapters/codex.ts"))};
    import { readTailNoFollow } from ${JSON.stringify(join(root, "adapters/shared/safe-fs.ts"))};
    let refused = "no";
    try { readTailNoFollow(${JSON.stringify(join(d, "t.jsonl"))}, 1000); } catch (e) { refused = String((e as Error).message); }
    console.log(refused, JSON.stringify(readRolloutTail(${JSON.stringify(join(d, "t.jsonl"))})));`, d);
  expect(r.exitedDueToTimeout).toBeFalsy();
  expect(r.stdout.toString()).toContain("transcript is not a regular file");
  expect(r.stdout.toString()).toContain('{"records":[],"whole":false}');
});

test("a link in place of the transcript is not followed", () => {
  const d = tmp();
  writeFileSync(join(d, "real.jsonl"), '{"a":1}\n');
  symlinkSync(join(d, "real.jsonl"), join(d, "t.jsonl"));
  expect(() => readTailNoFollow(join(d, "t.jsonl"), 1000)).toThrow("link");
  expect(readRolloutTail(join(d, "t.jsonl"))).toEqual({ records: [], whole: false });
});

test("a missing file is null; a directory is refused", () => {
  const d = tmp();
  expect(readTailNoFollow(join(d, "none"), 100)).toBeNull();
  mkdirSync(join(d, "dir"));
  expect(() => readTailNoFollow(join(d, "dir"), 100)).toThrow("not a regular file");
});

test("only the last window is read, whatever the file's size, and whole says whether it began at the start", () => {
  const d = tmp();
  writeFileSync(join(d, "big.jsonl"), "x".repeat(10_000) + "\nlast\n");
  const t = readTailNoFollow(join(d, "big.jsonl"), 100)!;
  expect(t.text.length).toBe(100);
  expect(t.text.endsWith("last\n")).toBe(true);
  expect(t.whole).toBe(false);
  expect(readTailNoFollow(join(d, "big.jsonl"), 1_000_000)!.whole).toBe(true);
});

test("the adapters use the safe reader and no plain open of a transcript remains", () => {
  const root = join(import.meta.dir, "..");
  for (const f of ["adapters/claude-code.ts", "adapters/codex.ts"]) {
    const src = require("node:fs").readFileSync(join(root, f), "utf8");
    expect(src).toContain("readTailNoFollow(");
    expect(src).not.toMatch(/\bopenSync\(/);
  }
});
