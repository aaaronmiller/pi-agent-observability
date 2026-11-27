import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const manifests = ["apps/observability/package.json", "extension/package.json"];

type Dep = { manifest: string; name: string; version: string };

function listed(): Dep[] {
  const out: Dep[] = [];
  for (const m of manifests) {
    const j = JSON.parse(readFileSync(join(root, m), "utf8"));
    for (const k of ["dependencies", "devDependencies", "peerDependencies"]) {
      for (const [name, version] of Object.entries<string>(j[k] ?? {})) out.push({ manifest: m, name, version });
    }
  }
  return out;
}

describe("dependencies are pinned and recorded", () => {
  test("no version is latest or a wildcard", () => {
    const loose = listed().filter((d) => d.version === "latest" || d.version === "*" || /^[\^~><]/.test(d.version));
    expect(loose.map((d) => `${d.name}@${d.version}`)).toEqual([]);
  });

  test("every dependency has a row with licence, exact version and date read", () => {
    const path = join(root, "docs/dependencies.md");
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    const missing: string[] = [];
    for (const d of listed()) {
      const row = text.split("\n").find((l) => l.startsWith("|") && l.includes(`\`${d.name}\``));
      const ok = row && row.includes(d.version) && /\d{4}-\d{2}-\d{2}/.test(row) && row.split("|").filter((c) => c.trim()).length >= 4;
      if (!ok) missing.push(d.name);
    }
    expect(missing).toEqual([]);
  });
});
