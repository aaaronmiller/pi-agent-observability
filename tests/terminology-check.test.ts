import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENT_NAMES, FIELD_NAMES, KIND_NAMES } from "../shared/vocabulary";

const run = (list: string) => Bun.spawnSync(["bun", "run", join(import.meta.dir, "../scripts/vocabulary-check.ts"), join(import.meta.dir, "fixtures", list)]);

test("given a list that lacks some names, the check prints each one and exits non-zero", () => {
  const r = run("terminology-list.json");
  const out = r.stdout.toString();
  expect(r.exitCode).toBe(1);
  expect(out).toContain("kinds: placement");
  expect(out).toContain("event_names: capture.loss");
  expect(out).toContain("fields: semconv_version");
  expect(out).toContain("3 name(s) defined only in this project");
});

test("given a list holding every name, it prints nothing missing and exits zero", () => {
  const d = mkdtempSync(join(tmpdir(), "obs-term-"));
  try {
    const f = join(d, "list.json");
    writeFileSync(f, JSON.stringify({ kinds: KIND_NAMES.map((k) => k.name), event_names: EVENT_NAMES.map((e) => e.name), fields: FIELD_NAMES.map((x) => x.name) }));
    const r = Bun.spawnSync(["bun", "run", join(import.meta.dir, "../scripts/vocabulary-check.ts"), f]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("every name is in the list");
  } finally { rmSync(d, { recursive: true, force: true }); }
}, 60_000);

test("an unreadable list is a usage error, not a pass", () => {
  expect(run("does-not-exist.json").exitCode).toBe(2);
});
