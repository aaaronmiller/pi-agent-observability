/**
 * Removes key-shaped values before anything is buffered, sent or stored (REQ-024, research R-06).
 * Works on text and on any nested value; never throws; bounded in depth.
 */
export const REDACTED = "[redacted]";

// Any name holding one of these is a credential holder, whatever the value type. `token` is handled
// apart (TOKEN_NAME) because `total_tokens` and friends are counts, not credentials.
const KEY_NAMES = /(pass(word|wd)?|secret|api[_-]?key|apikey|auth(orization)?|credential|private[_-]?key|cookie)/i;
const TOKEN_NAME = /token/i;
// A count of tokens: plural name, or a count/limit word next to token. Kept only when the value is a number.
const TOKEN_COUNT_NAME = /(tokens|token[_-]?(count|limit|usage|budget|total|used))$/i;

function isSecretKey(k: string, x: unknown): boolean {
  if (KEY_NAMES.test(k)) return true;
  if (!TOKEN_NAME.test(k)) return false;
  return !(typeof x === "number" && TOKEN_COUNT_NAME.test(k));
}

const TEXT_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE\s+KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE\s+KEY-----|$)/g,
  /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi,
  /\b(?:authorization|proxy-authorization)\s*:\s*\S+(?:\s+\S+)?/gi,
  /\b[A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*\s*=\s*\S+/gi,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /\b[A-Za-z]{2,12}key_[A-Za-z0-9_]{16,}/g, // made-up prefixed key strings in fixtures
];

// A person's home folder is private: the user name in a path is removed.
const HOME_PATHS = /(?:\/home|\/Users)\/[^\/\s"'`\\\])}>,;]+|[A-Za-z]:[\\\/]Users[\\\/][^\\\/\s"'`\])}>,;]+/gi;

export function redactText(s: string): string {
  if (typeof s !== "string") return String(s);
  let out = s.replace(HOME_PATHS, "<home>");
  for (const p of TEXT_PATTERNS) out = out.replace(p, REDACTED);
  return out;
}

export function redactValue(v: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof v === "string") return redactText(v);
  if (v === null || typeof v !== "object") return v;
  if (depth > 12) return REDACTED;
  if (seen.has(v as object)) return "[cycle]";
  seen.add(v as object);
  if (Array.isArray(v)) return v.map((x) => redactValue(x, depth + 1, seen));
  if (v instanceof Error) return redactText(`${v.name}: ${v.message}`);
  if (v instanceof Map) return redactValue(Object.fromEntries([...v].map(([k, x]) => [String(k), x])), depth + 1, seen);
  if (v instanceof Set) return redactValue([...v], depth + 1, seen);
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (k === "__proto__") continue;
    // names are scanned too: a map keyed by a credential must not carry it
    out[redactText(k)] = isSecretKey(k, x) ? REDACTED : redactValue(x, depth + 1, seen);
  }
  return out;
}
