import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const tracked = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root }).stdout.toString().split("\0").filter(Boolean)
  .filter((f) => !/\.(png|jpg|jpeg|gif|ico|lock|sqlite)$/.test(f));

// Real names are matched by the SHA-256 digest of one lower-case word, never by value.
const BLOCKED_WORD_DIGESTS = new Set([
  "566cdc74030ce4ac149d1936f2e81d27ef44e6eb6a15f6acb4913ceb9beb7e43",
  "a1298b1efeb9eeb013b44588b0e0e4520b2a23b28842189a811276f06331eae0",
  "d8709d8b3046a33362862ec89d810d13c200d1efca5a702453064e97773ecd2b",
  "7dde96fdfdb09689c9e4c3e8b54ce7e91f43e3d35867671673a2201efeb2e51d",
  "382a803dcc0de9618b141c904dde30f933985956df74ce7fd9886494c7a35a60",
]);
const ALLOWED_NAMES = new Set(["user", "u"]);
// a hyphenated name is also tried with its hyphens removed
const words = (t: string) => (t.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []).flatMap((w) => (w.includes("-") ? [w, w.replace(/-/g, "")] : [w]));
const digest = (w: string) => createHash("sha256").update(w).digest("hex");

describe("public repository hygiene", () => {
  test("no home-directory path, absolute or home-relative, in any tracked file outside the planning record", () => {
    const hits: string[] = [];
    for (const f of tracked) {
      if (f.startsWith("specs/")) continue;
      const t = readFileSync(join(root, f), "utf8");
      t.split("\n").forEach((line, i) => {
        const abs = [...line.matchAll(/\/(?:home|Users)\/([A-Za-z0-9._-]+)/g)].some((m) => !ALLOWED_NAMES.has(m[1]));
        if (abs || /(^|[^A-Za-z0-9_.$])~\//.test(line)) hits.push(`${f}:${i + 1}`);
      });
    }
    expect(hits).toEqual([]);
  });
  test("no network address of four numbers other than the loopback address, no email address", () => {
    const hits: string[] = [];
    for (const f of tracked) {
      if (f.startsWith("specs/")) continue;
      const t = readFileSync(join(root, f), "utf8");
      for (const m of t.matchAll(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g)) {
        const parts = m.slice(1).map(Number);
        const isVersionLike = parts.some((p) => p > 255);
        if (!isVersionLike && m[0] !== "127.0.0.1" && m[0] !== "0.0.0.0") hits.push(`${f}: ${m[0]}`);
      }
      if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/.test(t.replace(/@[a-z-]+\/[a-z-]+/gi, ""))) hits.push(`${f}: email-like`);
    }
    expect(hits).toEqual([]);
  });
  test("no real name from the operator's digest list appears as a word in a tracked file", () => {
    const hits: string[] = [];
    for (const f of tracked) {
      if (f.startsWith("specs/") || f === "tests/public-repo.test.ts") continue;
      for (const w of new Set(words(readFileSync(join(root, f), "utf8")))) if (BLOCKED_WORD_DIGESTS.has(digest(w))) hits.push(f);
    }
    expect(hits).toEqual([]);
  }, 60_000);
});
