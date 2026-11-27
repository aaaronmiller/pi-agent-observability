/** Part versions (REQ-023): each of the five parts keeps a version file; a part whose folder is missing answers `absent`. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const PARTS = ["telemetry", "views", "events", "reporting", "evaluation"] as const;
export type Part = (typeof PARTS)[number];
export type PartVersions = Record<Part, string>;

function readVersion(path: string): string {
  try {
    const v = readFileSync(path, "utf8").trim();
    return /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(v) ? v : "absent";
  } catch { return "absent"; }
}

/** `root` holds one folder per part, each with a VERSION file; with no root only this part's own file is read. */
export function partVersions(o: { root: string | null; eventsFile?: string }): PartVersions {
  const out = {} as PartVersions;
  for (const p of PARTS) {
    const fromRoot = o.root ? readVersion(join(o.root, p, "VERSION")) : "absent";
    out[p] = p === "events" && fromRoot === "absent" && o.eventsFile ? readVersion(o.eventsFile) : fromRoot;
  }
  return out;
}

/** The health route's body: part versions and counts only. */
export function healthAnswer(o: { root: string | null; eventsFile?: string }, figures: { uptime_s: number; events_total: number; sessions_total?: number }) {
  return { ok: true, parts: partVersions(o), ...figures };
}
