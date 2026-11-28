// Finding 4: a planted link is never followed when state is read or written, and state is written only through safe-fs.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnv, freePort, until } from "./harness";
import { atomicWriteOwnerOnly, readFileNoFollow, readOwnerFile } from "../adapters/shared/safe-fs";

const ROOT = join(import.meta.dir, "..");
const TOKEN = "state-links-token-1234567890";
let dir: string, base: string, proc: { kill(): void }, legacy: string, victim: string;
const auth = { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const snap = JSON.stringify({ generatedAt: "2026-11-27T00:00:00Z", projects: [{ name: "alpha" }] });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "obs-links-"));
  const env = testEnv(dir, { OBS_PORT: String(freePort()), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: TOKEN });
  legacy = join(dir, "state", "legacy");
  victim = join(dir, "victim.txt");
  writeFileSync(victim, "do not touch");
  proc = Bun.spawn(["bun", "run", join(ROOT, "apps/observability/server.ts")], { cwd: ROOT, stdout: "ignore", stderr: "ignore", env });
  base = `http://127.0.0.1:${env.OBS_PORT}`;
  await until(async () => (await fetch(`${base}/health`)).ok);
}, 30000);
afterAll(() => { proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

test("a link planted at the old fixed temporary name is not written through", async () => {
  symlinkSync(victim, join(legacy, "projects.json.tmp"));
  const r = await fetch(`${base}/projects`, { method: "POST", headers: auth, body: snap });
  expect(r.status).toBe(200);
  expect(readFileSync(victim, "utf8")).toBe("do not touch");
}, 60_000);

test("the stored snapshot is an owner-only file in an owner-only folder", () => {
  expect(statSync(join(legacy, "projects.json")).mode & 0o777).toBe(0o600);
  expect(statSync(legacy).mode & 0o077).toBe(0);
  expect(readdirSync(legacy).filter((n) => n.endsWith(".tmp") && !lstatSync(join(legacy, n)).isSymbolicLink())).toEqual([]);
});

test("a link planted at the snapshot file is refused on write and on read, and its target is neither changed nor served", async () => {
  rmSync(join(legacy, "projects.json"));
  symlinkSync(victim, join(legacy, "projects.json"));
  const w = await fetch(`${base}/projects`, { method: "POST", headers: auth, body: snap });
  expect(w.status).toBe(500);
  expect(readFileSync(victim, "utf8")).toBe("do not touch");
  const g = await fetch(`${base}/projects`, { headers: auth });
  expect(g.status).toBe(500);
  expect(await g.text()).not.toContain("do not touch");
}, 60_000);

test("safe-fs refuses a link on read and on write, and writes with a random exclusive name", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-sfs-"));
  try {
    const t = join(d, "target"), real = join(d, "real");
    writeFileSync(real, "x", { mode: 0o600 });
    symlinkSync(real, t);
    expect(() => readOwnerFile(t)).toThrow(/link/);
    expect(() => readFileNoFollow(t)).toThrow(/link/);
    expect(() => atomicWriteOwnerOnly(t, "y")).toThrow(/link/);
    expect(readFileSync(real, "utf8")).toBe("x");
    // a link at a guessable temporary name does not matter: the name is random
    mkdirSync(join(d, "f"));
    symlinkSync(real, join(d, "f", "s.json.tmp"));
    atomicWriteOwnerOnly(join(d, "f", "s.json"), "z");
    expect(readFileSync(real, "utf8")).toBe("x");
    expect(statSync(join(d, "f", "s.json")).mode & 0o777).toBe(0o600);
    expect(readFileNoFollow(join(d, "missing"))).toBeNull();
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// State is read and written through safe-fs only. Files that are inputs and not state are listed with the reason.
const INPUT_FILES: Record<string, string> = {
  "apps/observability/settings.ts": "the operator's settings file: an input the operator names",
  "apps/observability/versions.ts": "the component's own VERSION file, shipped with the code",
  "apps/observability/read-interface/answers.ts": "a harness's own session log, read by locator: an input",
  "apps/observability/stream-unread.ts": "the kernel's own connection table (/proc/net/tcp), read-only and not state: it holds the send queue of each stream's socket",
  "apps/observability/views-server.ts": "the shipped screen files, read-only and confined to public/",
};
function sources(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === "public") continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (n.endsWith(".ts") && !n.endsWith(".test.ts")) out.push(p);
  }
  return out;
}
test("no direct file write, rename or read of state outside safe-fs", () => {
  const files = [...sources(join(ROOT, "apps/observability")), ...sources(join(ROOT, "adapters/shared")), join(ROOT, "extension/pi-observability.ts")];
  const sink = /\b(readFileSync|writeFileSync|appendFileSync|renameSync|copyFileSync|createWriteStream|createReadStream|openSync|mkdirSync|unlinkSync|rmSync|readdirSync|truncateSync|symlinkSync|Bun\.write|Bun\.file|fs\.promises)\b/;
  const bad: string[] = [];
  for (const f of files) {
    const rel = f.slice(ROOT.length + 1);
    if (rel === "adapters/shared/safe-fs.ts" || INPUT_FILES[rel]) continue;
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (sink.test(line)) bad.push(`${rel}:${i + 1}: ${line.trim().slice(0, 90)}`);
    });
  }
  expect(bad).toEqual([]);
});
