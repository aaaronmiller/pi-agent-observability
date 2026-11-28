// Review 3, finding 3: a FIFO planted where the extension reads a file must be refused, not waited on for ever; a hard link to the buffer is refused.
import { afterAll, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnv } from "./harness";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "obs-fifo-")); roots.push(d); return d; };
const fifo = (path: string) => { const r = Bun.spawnSync(["mkfifo", path]); if (r.exitCode !== 0) throw new Error("mkfifo failed"); };

/** Runs the probe with an alarm: a hang is a failure. */
function probe(mode: string, dir: string, state: string) {
  const r = Bun.spawnSync(["bun", "run", join(import.meta.dir, "fixtures", "fifo-probe.ts"), mode, dir], { env: testEnv(state, { OBS_LOCAL_STATE: join(state, "state", "local") }), cwd: dir, stdout: "pipe", stderr: "pipe", timeout: 8000, killSignal: "SIGKILL" });
  const out0 = r.stdout.toString().trim();
  return { hung: r.exitedDueToTimeout === true || out0 === "", out: r.stdout.toString().trim(), err: r.stderr.toString() };
}

test("a FIFO at the lock's owner file does not hang the lock", () => {
  const d = tmp();
  mkdirSync(join(d, ".lock"), { mode: 0o700 });
  fifo(join(d, ".lock", "owner"));
  const r = probe("lock", d, d);
  expect(r.hung).toBe(false);
  expect(r.out).toMatch(/^(refused:|took:)/);
});

for (const mode of ["append", "peek", "count"]) {
  test(`a FIFO in place of the buffer file is refused by ${mode}, not waited on`, () => {
    const d = tmp();
    mkdirSync(join(d, "buf"), { mode: 0o700 });
    fifo(join(d, "buf", "p.ndjson"));
    const r = probe(mode, d, d);
    expect(r.hung).toBe(false);
    expect(r.out).toMatch(/^refused:.*not (an owner-only )?(a )?regular file/);
  });
}

test("a FIFO in place of a file read with no link followed, or an owner file, is refused", () => {
  for (const mode of ["nofollow", "owner"]) {
    const d = tmp();
    fifo(join(d, "file"));
    const r = probe(mode, d, d);
    expect(r.hung).toBe(false);
    expect(r.out).toMatch(/^refused:.*not a regular file/);
  }
});

test("a .env that is a FIFO in the working folder does not hang session start", () => {
  const d = tmp();
  const work = join(d, "work"); mkdirSync(work, { mode: 0o700 });
  fifo(join(work, ".env"));
  const r = probe("extension", work, d);
  expect(r.hung).toBe(false);
  expect(r.out).toBe("took:session started");
});

test("a buffer file with a second hard link is refused", () => {
  const d = tmp();
  const dir = join(d, "buf"); mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, "p.ndjson");
  writeFileSync(file, '{"producer_id":"p","producer_epoch":1,"seq":1,"name":"x","payload":{}}\n', { mode: 0o600 });
  linkSync(file, join(d, "other-name"));
  for (const mode of ["append", "peek", "count"]) {
    const r = probe(mode, d, d);
    expect(r.hung).toBe(false);
    expect(r.out).toMatch(/^refused:.*link/);
  }
});
