/**
 * Removes key-shaped values before anything is buffered, sent or stored (REQ-024, research R-06).
 * Works on text and on any nested value; never throws; bounded in depth.
 */
export const REDACTED = "[redacted]";

/**
 * Review 4, finding 3: redaction runs in time linear in the text, so no input can hold a lock or the harness. Three rules make it so:
 * text past MAX_SCAN_CHARS is cut (never passed on unscanned); a run of 200 or more name characters is a blob, not a name, and is
 * replaced before any pattern runs (so no pattern scans a long run again and again); and every pattern starts only at the start of a
 * run (a lookbehind, not a word boundary), so none starts in the middle of a run it has already scanned.
 */
export const MAX_SCAN_CHARS = 128 * 1024;
const LONG_RUN = /[A-Za-z0-9._%+-]{200,}/g;
const SEPARATOR_ONLY = /^[-._+%]+$/;

// A key name is read as whole words (snake_case, kebab-case and camelCase are split), never as a substring: `tests_passed`,
// `author`, `bypass_cache`, `tokens_per_second` and `token_usage` hold no credential. A name is a credential holder when one
// of its words is a credential word, or when `token` comes alone or after a word that says what kind of token it is.
// Key-shaped values are caught by their shape (TEXT_PATTERNS) under any name.
const CREDENTIAL_WORDS = new Set(["password", "passwd", "passphrase", "pwd", "secret", "secrets", "credential", "credentials", "cookie", "cookies", "authorization", "apikey", "privatekey", "bearer", "jwt", "webhook"]);
const TOKEN_KINDS = new Set(["access", "auth", "refresh", "id", "session", "bearer", "csrf", "xsrf", "api", "bot", "oauth", "client", "login", "service", "personal", "secret", "private", "github", "gitlab", "slack", "npm", "aws", "openai", "anthropic", "google", "gcp", "hf", "pat", "x", "gh"]);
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
  // `pass` next to other words (MY_PASS) and a bare `key` hold a credential when they hold text; a number under them is a figure.
  if ((w.includes("pass") || (w.length === 1 && w[0] === "key")) && typeof x === "string" && x !== "") return true;
  const i = w.indexOf("token");
  if (i > 0 && TOKEN_KINDS.has(w[i - 1])) return true;
  if (i >= 0 && (w[i + 1] === "value" || w[i + 1] === "string")) return true;
  const j = w.indexOf("key");
  if (j > 0 && KEY_KINDS.has(w[j - 1])) return true;
  return false;
}

// `name: value`, `name=value` and `"name": "value"` written inside text, for names that hold credentials.
// `tokens` (a count) is not such a name; a number, a state word, null or a yes/no after it is not a secret.
// A name and a value may be written inside a JSON string that is itself in JSON, so each quote can carry backslashes (\"name\": \"value\").
const NAMED_SECRET = /((?:pass(?:word|wd)?|pwd|secret|api[_-]?key|apikey|webhook[_-]?url|token(?!s)|credential|private[_-]?key)[A-Za-z0-9_-]*(?:\\*["'])?\s*[:=]\s*)(\[redacted\]|\\+"[^"\\]*\\+"|"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi;
const HOLDS_NO_SECRET = /^["']?(null|none|undefined|true|false|\d+(\.\d+)?|observed|estimated|stale|unavailable|conflicting|\[redacted\])["']?$/i;
// A password inside an address: scheme://user:password@host
const URL_PASSWORD = /((?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\/\s:@]*:)[^\/\s@]+(@)/gi;
// A cookie header carries every cookie of the request or the one being set: the rest of the line goes.
const COOKIE_HEADER = /\b(?:set-)?cookie\s*:[^\r\n]*/gi;
// A flag whose name is a credential and whose value follows after a space: `--token VALUE`, `--password VALUE`, `--api-key VALUE`.
const FLAG_WITH_VALUE = /(--[A-Za-z0-9][A-Za-z0-9_-]*)(\s+)(?!-)("[^"]*"|'[^']*'|\S+)/g;
// mysql-style `-pVALUE` (no space): not a port number (`-p22`), not a path (`-p/tmp/x`), not the bare `-p` of mkdir.
const SHORT_PASSWORD_FLAG = /(^|\s)-p(?!\d+(?=\s|$))(?![\/.~\s-])(\S+)/g;
// curl's `-u user:password` and `--user user:password`; `git push -u origin` has no colon and is left alone.
const CURL_USER = /(\s(?:-u|--user)(?:\s+|=))("[^"\s]*:[^"]*"|'[^'\s]*:[^']*'|[^\s:'"]+:\S+)/g;
// A chat or workflow webhook address is itself the credential (anyone who has it can post).
const WEBHOOK_URL = /https?:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)\/|(?:[a-z0-9-]+\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/|[a-z0-9.-]*webhook\.office\.com\/|[a-z0-9.-]*\.logic\.azure\.com\/|chat\.googleapis\.com\/v1\/spaces\/)[^\s"'`<>)\]]+/gi;
// A person's address, a `user@host` shell prompt, and another user's home written `~user` (`git@host:path` remotes, `pkg@1.2.3` versions, a plain tilde-slash path and `HEAD~2` are not these).
const EMAIL = /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
const PROMPT = /\b(?!git@)[a-z_][a-z0-9_-]{0,31}@[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)*(?=:[~\/]|\s+[~\/]|:?\s*[$#%>]\s)/g;
const TILDE_USER = /(?<![\w\/~.-])~[a-z_][a-z0-9_-]*(?=\/|\b)/gi;

const TEXT_PATTERNS: [string, RegExp][] = [
  ["private", /-----BEGIN [A-Z ]*PRIVATE\s+KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE\s+KEY-----|$)/g],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi],
  ["authorization", /\b(?:authorization|proxy-authorization)\s*:\s*\S+(?:\s+\S+)?/gi],
  ["=", /(?<![A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*\s*=\s*\S+/gi],
  ["-", /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g],
  ["gh", /\bgh[pousr]_[A-Za-z0-9]{20,}/g],
  ["github_pat_", /\bgithub_pat_[A-Za-z0-9_]{20,}/g],
  ["xox", /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ["akia", /\bAKIA[0-9A-Z]{16}\b/g],
  ["aiza", /\bAIza[0-9A-Za-z_-]{30,}/g],
  ["eyj", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g],
  ["key_", /\b[A-Za-z]{2,12}key_[A-Za-z0-9_]{16,}/g], // made-up prefixed key strings in fixtures
];

// A person's home folder is private: the user name in a path is removed.
const HOME_PATHS = /(?:\/home|\/Users)\/[^\/\s"'`\\\])}>,;]+|[A-Za-z]:[\\\/]Users[\\\/][^\\\/\s"'`\])}>,;]+/gi;

export function redactText(s: string): string {
  if (typeof s !== "string") return String(s);
  if (s.length > MAX_SCAN_CHARS) s = s.slice(0, MAX_SCAN_CHARS) + " [truncated]";
  s = s.replace(LONG_RUN, (m) => (SEPARATOR_ONLY.test(m) ? m.slice(0, 3) : REDACTED));
  // A pass runs only when the text holds the characters it needs (a cheap native search), so ordinary text costs a few searches, not thirty scans.
  const lc = s.toLowerCase();
  const has = (x: string) => lc.includes(x);
  let out = s;
  if (has("/home") || has("users")) out = out.replace(HOME_PATHS, "<home>");
  if (has("~")) out = out.replace(TILDE_USER, "<home>");
  if (has("://")) out = out.replace(WEBHOOK_URL, REDACTED).replace(URL_PASSWORD, `$1${REDACTED}$2`);
  if (has("cookie")) out = out.replace(COOKIE_HEADER, (m) => m.slice(0, m.indexOf(":") + 1) + ` ${REDACTED}`);
  for (const [gate, p] of TEXT_PATTERNS) if (gate === "" || has(gate)) out = out.replace(p, REDACTED);
  if (has(":") || has("=")) out = out.replace(NAMED_SECRET, (m, name: string, value: string) => (HOLDS_NO_SECRET.test(value.replace(/\\/g, "")) ? m : name + REDACTED));
  if (has("--")) out = out.replace(FLAG_WITH_VALUE, (m, flag: string, ws: string, value: string) => (isSecretKey(flag.slice(2), value) && !HOLDS_NO_SECRET.test(value) ? flag + ws + REDACTED : m));
  if (has("-p")) out = out.replace(SHORT_PASSWORD_FLAG, `$1-p${REDACTED}`);
  if (has("-u")) out = out.replace(CURL_USER, `$1${REDACTED}`);
  if (has("@")) out = out.replace(EMAIL, "<email>").replace(PROMPT, "<user@host>");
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
