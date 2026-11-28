import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ENVELOPE_VERSION, validateEvent } from "../shared/envelope";
import { READ_INTERFACE_VERSION, READ_QUESTIONS } from "../apps/observability/read-interface/service";
import { makeReading } from "../shared/reading";

const ROOT = join(import.meta.dir, "..");
const load = (f: string) => JSON.parse(readFileSync(join(ROOT, "forms", f), "utf8"));

/** A small checker for the parts of JSON Schema the forms use: type, required, enum, properties, additionalProperties, items. */
function check(schema: any, v: any, path = "$"): string[] {
  const errs: string[] = [];
  const types = schema.type ? [].concat(schema.type) : null;
  const actual = v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;
  if (types && !types.includes(actual) && !(actual === "integer" && types.includes("number"))) return [`${path}: ${actual} is not ${types.join("|")}`];
  if (schema.enum && !schema.enum.includes(v)) errs.push(`${path}: not one of the allowed values`);
  if (actual === "object" && schema.properties) {
    for (const r of schema.required ?? []) if (!(r in v)) errs.push(`${path}.${r}: missing`);
    for (const [k, x] of Object.entries(v)) {
      if (schema.properties[k]) errs.push(...check(schema.properties[k], x, `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}.${k}: unknown field`);
    }
  }
  if (actual === "array" && schema.items) v.forEach((x: any, i: number) => errs.push(...check(schema.items, x, `${path}[${i}]`)));
  return errs;
}

test("the two forms exist, each with a version, and no other form is published", () => {
  expect(existsSync(join(ROOT, "forms/event-envelope.json"))).toBe(true);
  expect(existsSync(join(ROOT, "forms/read-interface.json"))).toBe(true);
  expect(load("event-envelope.json").version).toBe(ENVELOPE_VERSION);
  expect(load("read-interface.json").version).toBe(READ_INTERFACE_VERSION);
  expect(readdirSync(join(ROOT, "forms")).sort()).toEqual(["event-envelope.json", "read-interface.json"]); // no workflow form, no status header form (H-3)
});

test("a fixture event validates against the envelope form and against the validator; a broken one fails both", () => {
  const form = load("event-envelope.json").schema;
  const ok = { envelope_version: "1", producer_id: "p", producer_epoch: 1, seq: 1, source: "harness-a", machine_id: "machine-a", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "tool.start", payload: {} };
  expect(check(form, ok)).toEqual([]);
  expect(validateEvent(ok).ok).toBe(true);
  const broken = { ...ok, seq: "one", extra: 1 } as any;
  expect(check(form, broken).length).toBeGreaterThan(0);
  expect(validateEvent(broken).ok).toBe(false);
  const { kind: _k, ...noKind } = ok;
  expect(check(form, noKind)).toContain("$.kind: missing");
});

test("the read interface form names every question and an answer validates against it", () => {
  const form = load("read-interface.json");
  expect(form.questions.map((q: any) => q.name)).toEqual([...READ_QUESTIONS]);
  const reading = makeReading({ subject: "s", measure: "m", value: 1, state: "observed", source: "x", observed_at: "2026-11-27T10:00:00.000Z" });
  const answer = { interface_version: READ_INTERFACE_VERSION, question: "outcomes", answered_at: "2026-11-27T10:00:01.000Z", readings: [reading] };
  expect(check(form.answer_schema, answer)).toEqual([]);
  expect(check(form.answer_schema, { ...answer, readings: [{ ...reading, state: "idle" }] }).length).toBeGreaterThan(0);
});

test("the forms in the tree are what the script writes", () => {
  const r = Bun.spawnSync(["bun", "run", join(ROOT, "scripts/write-forms.ts"), "--check"], { cwd: ROOT });
  expect(r.exitCode).toBe(0);
}, 60_000);
