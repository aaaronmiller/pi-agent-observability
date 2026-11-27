/** The source list (REQ-158; data-model.md `Event.source`): one entry per source, each of one of four types. */
export const SOURCE_TYPES = ["session", "harness", "gateway", "machine"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];
export type SourceEntry = { source: string; type: SourceType; interval_seconds?: number };

const NAME = /^[A-Za-z0-9._:-]{1,128}$/;

export function checkEntry(e: unknown): string | null {
  if (e === null || typeof e !== "object" || Array.isArray(e)) return "an entry must be an object";
  const x = e as Record<string, unknown>;
  if (typeof x.source !== "string" || !NAME.test(x.source)) return "an entry needs a plain source name";
  if (typeof x.type !== "string" || !(SOURCE_TYPES as readonly string[]).includes(x.type)) return `${String(x.type).slice(0, 20)} is not a source type`;
  if (x.interval_seconds !== undefined && !(typeof x.interval_seconds === "number" && x.interval_seconds > 0)) return "interval_seconds must be a positive number";
  return null;
}

export function parseSourceList(list: unknown): { ok: true; entries: SourceEntry[] } | { ok: false; reason: string } {
  if (!Array.isArray(list)) return { ok: false, reason: "the source list must be a list" };
  const seen = new Set<string>();
  for (const e of list) {
    const bad = checkEntry(e);
    if (bad) return { ok: false, reason: bad };
    const name = (e as SourceEntry).source;
    if (seen.has(name)) return { ok: false, reason: `source ${name} is listed twice` };
    seen.add(name);
  }
  return { ok: true, entries: list as SourceEntry[] };
}

/** A new list with the source added; a source of another type, or a name already listed, is refused. */
export function registerSource(list: SourceEntry[], entry: SourceEntry): SourceEntry[] {
  const bad = checkEntry(entry);
  if (bad) throw new Error(bad);
  const next = [...list, entry];
  const parsed = parseSourceList(next);
  if (!parsed.ok) throw new Error(parsed.reason);
  return next;
}

/** An empty list means every source that has sent an event (provisional, H-20). */
export const sourceAllowed = (list: SourceEntry[] | undefined, source: string): boolean =>
  !list || list.length === 0 || list.some((e) => e.source === source);
