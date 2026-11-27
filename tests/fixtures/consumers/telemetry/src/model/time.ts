// Times in a record are RFC 3339 with an explicit zone, and are stored in UTC.
// A string that Date.parse would accept but RFC 3339 does not (a bare date, a
// time with no zone, "Nov 27 2026", a number) is unreadable, never a guess.
export const DEFAULT_FUTURE_SKEW_SECONDS = 120;

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|[+-]\d{2}:\d{2})$/;

const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

// The UTC form (`YYYY-MM-DDTHH:MM:SSZ`, with milliseconds only when not zero), or null
// when the value is not RFC 3339 with a zone.
export function normaliseTime(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 40) return null;
  const m = v.match(RFC3339);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo) || h > 23 || mi > 59 || s > 59) return null;
  let offsetMinutes = 0;
  if (m[8] !== "Z" && m[8] !== "z") {
    const oh = Number(m[8].slice(1, 3));
    const om = Number(m[8].slice(4, 6));
    if (oh > 23 || om > 59) return null;
    offsetMinutes = (m[8][0] === "-" ? -1 : 1) * (oh * 60 + om);
  }
  const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0;
  const t = Date.UTC(y, mo - 1, d, h, mi, s, ms) - offsetMinutes * 60000;
  if (!Number.isFinite(t)) return null;
  return new Date(t).toISOString().replace(".000Z", "Z");
}

// True when the UTC time is later than now by more than the skew.
export function isFuture(utc: string, now: Date, skewSeconds: number = DEFAULT_FUTURE_SKEW_SECONDS): boolean {
  return Date.parse(utc) - now.getTime() > skewSeconds * 1000;
}
