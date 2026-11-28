/**
 * Removes key-shaped values before anything is buffered, sent or stored (REQ-024, research R-06).
 * Works on text and on any nested value; never throws; bounded in depth.
 */
export const REDACTED = "[redacted]";

// A key name is read as whole words (snake_case, kebab-case and camelCase are split), never as a substring: `tests_passed`,
// `author`, `bypass_cache`, `tokens_per_second` and `token_usage` hold no credential. A name is a credential holder when one
// of its words is a credential word, or when `token` comes alone or after a word that says what kind of token it is.
// Key-shaped values are caught by their shape (TEXT_PATTERNS) under any name.
const CREDENTIAL_WORDS = new Set(["password", "passwd", "passphrase", "pwd", "secret", "secrets", "credential", "credentials", "cookie", "cookies", "authorization", "apikey", "privatekey", "bearer", "jwt"]);
const TOKEN_KINDS = new Set(["access", "auth", "refresh", "id", "session", "bearer", "csrf", "xsrf", "api", "bot", "oauth", "client", "login", "service", "personal", "secret", "private", "github", "gitlab", "slack", "npm", "aws", "openai", "anthropic", "google", "gcp", "hf", "pat", "x"]);
// A word that says the field is a figure or a label about the thing, not the thing: a count, a limit, a state.
const MEASURE_WORDS = new Set(["count", "counts", "total", "limit", "usage", "used", "budget", "state", "standing", "size", "length", "ttl", "expires", "expiry", "enabled", "present", "type", "per", "rate", "max", "min", "number", "num", "age"]);
// Words that, next to `key`, make a credential.
const KEY_KINDS = new Set(["api", "private", "secret", "ssh", "signing", "encryption", "access"]);

function nameWords(k: string): string[] {
  return k.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function isSecretKey(k: string, x: unknown): boolean {
  // Nothing to hide in a null or a missing value (a token that is not there). A credential name hides any other type.
  if (x === null || x === undefined) return false;
  const w = nameWords(k);
  if (w.length === 0) return false;
  if (w.some((x2) => MEASURE_WORDS.has(x2))) return false;
  if (w.some((x2) => CREDENTIAL_WORDS.has(x2))) return true;
  if (w.length === 1 && (w[0] === "pass" || w[0] === "auth" || w[0] === "token")) return true;
  const i = w.indexOf("token");
  if (i > 0 && TOKEN_KINDS.has(w[i - 1])) return true;
  if (i >= 0 && (w[i + 1] === "value" || w[i + 1] === "string")) return true;
  const j = w.indexOf("key");
  if (j > 0 && KEY_KINDS.has(w[j - 1])) return true;
  return false;
}

// `name: value`, `name=value` and `"name": "value"` written inside text, for names that hold credentials.
// `tokens` (a count) is not such a name; a number, a state word, null or a yes/no after it is not a secret.
const NAMED_SECRET = /(["']?\b[A-Za-z0-9_-]*?(?:pass(?:word|wd)?|secret|api[_-]?key|apikey|token(?!s)|credential|private[_-]?key)[A-Za-z0-9_-]*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi;
const HOLDS_NO_SECRET = /^["']?(null|none|undefined|true|false|\d+(\.\d+)?|observed|estimated|stale|unavailable|conflicting|\[redacted\])["']?$/i;
// A password inside an address: scheme://user:password@host
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\/\s:@]*:)[^\/\s@]+(@)/gi;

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
  out = out.replace(URL_PASSWORD, `$1${REDACTED}$2`);
  for (const p of TEXT_PATTERNS) out = out.replace(p, REDACTED);
  out = out.replace(NAMED_SECRET, (m, name: string, value: string) => (HOLDS_NO_SECRET.test(value) ? m : name + REDACTED));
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
