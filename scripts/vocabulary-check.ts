#!/usr/bin/env bun
/**
 * Prints every kind, event name and shared field name of shared/vocabulary.ts that the Living Documents terminology list
 * lacks, and exits 1 when any name is defined only in this project (REQ-127). The comparison with the real list waits on
 * that list holding the names (H-5); the list is given as a JSON file: { "kinds": [], "event_names": [], "fields": [] }.
 * Usage: bun run scripts/vocabulary-check.ts <terminology-list.json>
 */
import { readFileSync } from "node:fs";
import { EVENT_NAMES, FIELD_NAMES, KIND_NAMES } from "../shared/vocabulary.ts";

export type TerminologyList = { kinds: string[]; event_names: string[]; fields: string[] };

export function missingFrom(list: TerminologyList): { kinds: string[]; event_names: string[]; fields: string[] } {
  const lack = (ours: string[], theirs: string[]) => ours.filter((n) => !theirs.includes(n));
  return {
    kinds: lack(KIND_NAMES.map((k) => k.name), list.kinds ?? []),
    event_names: lack(EVENT_NAMES.map((e) => e.name), list.event_names ?? []),
    fields: lack(FIELD_NAMES.map((f) => f.name), list.fields ?? []),
  };
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) { console.error("usage: vocabulary-check.ts <terminology-list.json>"); process.exit(2); }
  let list: TerminologyList;
  try { list = JSON.parse(readFileSync(file, "utf8")); } catch (e) { console.error(`cannot read the terminology list: ${(e as Error).message.slice(0, 120)}`); process.exit(2); }
  const m = missingFrom(list);
  const total = m.kinds.length + m.event_names.length + m.fields.length;
  for (const [what, names] of Object.entries(m)) for (const n of names) console.log(`${what}: ${n}`);
  console.log(total === 0 ? "every name is in the list" : `${total} name(s) defined only in this project`);
  process.exit(total === 0 ? 0 : 1);
}
