// Review 3, finding 6: an emit does not read, write and sync the producer state, the machine identity and the session folders
// file each time. Identity is kept in memory, sequence numbers are reserved in blocks, and the session folders file is bounded.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObsClient } from "../adapters/shared/obs-client";
import { ProducerState, SeqSource } from "../adapters/shared/producer-state";
import { ProjectIdentity } from "../adapters/shared/project-identity";
import { machineIdOrUnavailable } from "../adapters/shared/machine-id";
import { testEnv } from "./harness";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "obs-cost-")); roots.push(d); return d; };

describe("emit cost", () => {
  test("after the first emit, later emits rewrite neither the session folders file, nor the machine identity, and the producer state only once per block", () => {
    const d = tmp();
    const state = join(d, "state");
    const saved = process.env.OBS_LOCAL_STATE; process.env.OBS_LOCAL_STATE = state;
    try {
      const c = new ObsClient({ session_id: "session-cost", cwd: "/w/project", pool: "operator", tags: [] }, "http://127.0.0.1:1", "t", new SeqSource("producer-cost", new ProducerState(state)), join(d, "buf"));
      c.emit("custom", { custom_type: "x", data: 0 });
      const inode = (f: string) => { try { const s = statSync(join(state, f)); return `${s.ino}:${s.mtimeMs}`; } catch { return "none"; } };
      const before = { folders: inode("session-folders.json"), machine: inode("machine-id"), producers: inode("producers.json") };
      const seen = new Set<string>();
      const times: number[] = [];
      for (let i = 1; i <= 40; i++) { const t = performance.now(); c.emit("custom", { custom_type: "x", data: i }); times.push(performance.now() - t); seen.add(inode("producers.json")); }
      expect(inode("session-folders.json")).toBe(before.folders);
      expect(inode("machine-id")).toBe(before.machine);
      expect(seen.size).toBeLessThanOrEqual(2); // 40 numbers fit one block; the saved state moves at most once
      // No wall-clock bound here (review 4, finding 10): the cost is shown by what is not written, which does not move with the load of the machine.
      expect(times.length).toBe(40);
    } finally { if (saved === undefined) delete process.env.OBS_LOCAL_STATE; else process.env.OBS_LOCAL_STATE = saved; }
  });

  test("the machine identity is read once and kept", () => {
    const d = tmp();
    const saved = process.env.OBS_LOCAL_STATE; process.env.OBS_LOCAL_STATE = join(d, "state");
    try {
      const a = machineIdOrUnavailable();
      expect(a).toMatch(/^machine-/);
      rmSync(join(d, "state", "machine-id"));
      expect(machineIdOrUnavailable()).toBe(a); // no read of the file: it is gone, the answer is the same
    } finally { if (saved === undefined) delete process.env.OBS_LOCAL_STATE; else process.env.OBS_LOCAL_STATE = saved; }
  });

  test("a folder already identified for a session is answered from memory", () => {
    const d = tmp();
    const p = new ProjectIdentity(join(d, "state"));
    const id = p.identify("s1", "/w/a");
    const f = join(d, "state", "session-folders.json");
    const before = statSync(f);
    for (let i = 0; i < 20; i++) expect(p.identify("s1", "/w/a")).toBe(id);
    expect(statSync(f).ino).toBe(before.ino);
    expect(statSync(f).mtimeMs).toBe(before.mtimeMs);
  });

  test("the session folders file is bounded, keeps the newest sessions, and a folder keeps its identity", () => {
    const d = tmp();
    const p = new ProjectIdentity(join(d, "state"), { maxSessions: 20, maxProjects: 10 });
    const first = p.identify("session-0", "/w/stays");
    for (let i = 1; i <= 60; i++) { p.identify(`stays-${i}`, "/w/stays"); p.identify(`once-${i}`, `/w/once-${i}`); }
    const doc = JSON.parse(readFileSync(join(d, "state", "session-folders.json"), "utf8"));
    expect(Object.keys(doc.sessions).length).toBeLessThanOrEqual(20);
    expect(Object.keys(doc.projects).length).toBeLessThanOrEqual(12); // only the folders the kept sessions point at remain once the limit is passed
    expect(doc.sessions["once-60"].folder_path).toBe("/w/once-60");
    expect(doc.sessions["session-0"]).toBeUndefined();
    expect(doc.projects["/w/stays"]).toBe(first);
    expect(new ProjectIdentity(join(d, "state")).identify("session-new", "/w/stays")).toBe(first);
  }, 60_000); // it fsyncs 120 times: seconds on a loaded disk, so it has its own timeout
});

describe("sequence blocks", () => {
  test("a block is reserved once, numbers inside it rise by one, and the saved state is always ahead of every number handed out", () => {
    const d = tmp();
    const state = new ProducerState(join(d, "state"));
    const s = new SeqSource("producer-b", state);
    const nums = Array.from({ length: 200 }, () => s.next());
    for (let i = 1; i < nums.length; i++) expect(nums[i]).toBeGreaterThan(nums[i - 1]);
    expect(state.peekNext("producer-b")).toBeGreaterThan(nums[nums.length - 1]);
    expect(new Set(nums).size).toBe(200);
  });

  test("three processes and a crash: no number is handed out twice, and a start after a crash is above everything handed out before", () => {
    const d = tmp();
    const env = testEnv(d);
    const dir = join(d, "state", "shared");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const worker = join(import.meta.dir, "fixtures", "seq-worker.ts");
    const run = (count: number) => Bun.spawn(["bun", "run", worker, dir, String(count)], { env, stdout: "pipe", stderr: "pipe" });
    const done = async (p: ReturnType<typeof run>) => { const out = await new Response(p.stdout).text(); expect(await p.exited).toBe(0); return JSON.parse(out.trim()) as { epoch: number; got: number[] }; };
    return (async () => {
      const three = await Promise.all([run(150), run(150), run(150)].map(done));
      const all = three.flatMap((w) => w.got);
      expect(new Set(all).size).toBe(450);
      expect(new Set(three.map((w) => w.epoch)).size).toBe(3);
      for (const w of three) for (let i = 1; i < w.got.length; i++) expect(w.got[i]).toBeGreaterThan(w.got[i - 1]);
      // within one block a process's numbers follow each other with no gap
      for (const w of three) expect(w.got.slice(0, 64).every((n, i) => i === 0 || n === w.got[i - 1] + 1)).toBe(true);
      const after = await done(run(10)); // the three ended with unused numbers in their blocks, as a crash leaves them
      expect(Math.min(...after.got)).toBeGreaterThan(Math.max(...all));
      expect(new Set([...all, ...after.got]).size).toBe(460);
    })();
  }, 60_000);
});
