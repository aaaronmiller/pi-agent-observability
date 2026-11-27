// Finding 1: the pi extension must load the way pi loads it. Bun's own loader accepts a duplicate import; pi's (jiti under node) does not.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnv } from "./harness";

const ROOT = join(import.meta.dir, "..");
const JITI = join(ROOT, "extension", "node_modules", "jiti");
const LOADER = join(import.meta.dir, "fixtures", "load-extension.mjs");

function load(file: string) {
  const d = mkdtempSync(join(tmpdir(), "obs-extload-"));
  try {
    const r = Bun.spawnSync(["node", LOADER, JITI, file], { env: testEnv(d), cwd: d, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  } finally { rmSync(d, { recursive: true, force: true }); }
}

test("the pi extension loads under the strict loader pi uses", () => {
  const r = load(join(ROOT, "extension", "pi-observability.ts"));
  expect(r.err).not.toMatch(/already been declared/);
  expect(r.out.trim()).toBe("loaded");
  expect(r.code).toBe(0);
}, 30000);

test("the strict loader does reject a duplicate declaration (the check can fail)", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-extbad-"));
  try {
    const f = join(d, "bad.ts");
    writeFileSync(f, 'import { a } from "node:path";\nimport { a } from "node:os";\nexport default function () { return a; }\n');
    const r = load(f);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/already been declared/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
