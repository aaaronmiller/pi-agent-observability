import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync } from "node:fs";

const root = join(import.meta.dir, "..");
// built from pieces so this file does not hold the value it searches for
const FIXED = ["dev", "token"].join("");
const tracked = () => Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root }).stdout.toString().split("\0").filter(Boolean);

describe("no fixed development token", () => {
  test("no tracked file holds the fixed development token, matched without regard to case", () => {
    const hits: string[] = [];
    for (const f of tracked()) {
      if (f.startsWith("specs/")) continue; // the planning record names the value being removed
      let text = "";
      try { text = readFileSync(join(root, f), "utf8"); } catch { continue; }
      if (text.toLowerCase().includes(FIXED)) hits.push(f);
    }
    expect(hits).toEqual([]);
  });
});
