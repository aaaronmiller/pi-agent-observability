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
const PARTIAL_WORD_MAX = 256;

/**
 * Cuts text to at most `max` characters without leaving half a secret behind: when the cut falls inside a run of non-space
 * characters, that whole trailing run (up to 256 characters of it) is dropped too, so a key cut in two never keeps its first half. A
 * secret that starts before the cut and ends after it is gone entirely. The caller says that text was cut; nothing past the cut is kept.
 */
export function cutAtBoundary(s: string, max: number): { text: string; cut: boolean } {
  if (s.length <= max) return { text: s, cut: false };
  let end = max;
  if (!/\s/.test(s[max] ?? " ") && !/\s/.test(s[max - 1] ?? " ")) {
    const floor = Math.max(0, max - PARTIAL_WORD_MAX);
    while (end > floor && !/\s/.test(s[end - 1])) end--;
  }
  return { text: s.slice(0, end), cut: true };
}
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

const COUNT_OF_TOKENS = /^[A-Za-z0-9_]*tokens\s*=\s*\d+$/i;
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
  // Shapes added in review 4: npm, Hugging Face, Stripe-style live and test keys, GitLab, Twilio (account and API key sids) and DigitalOcean.
  ["npm_", /\bnpm_[A-Za-z0-9]{30,}/g],
  ["hf_", /\bhf_[A-Za-z0-9]{30,}/g],
  ["_", /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g],
  ["glpat-", /\bglpat-[A-Za-z0-9_-]{20,}/g],
  ["", /\b(?:SK|AC)[0-9a-f]{32}\b/g],
  ["dop_v1_", /\bdop_v1_[0-9a-f]{40,}/g],
];

// A person's home folder is private: the user name in a path is removed.
const HOME_PATHS = /(?:\/home|\/Users)\/[^\/\s"'`\\\])}>,;]+|[A-Za-z]:[\\\/]Users[\\\/][^\\\/\s"'`\])}>,;]+/gi;

export function redactText(s: string): string {
  if (typeof s !== "string") return String(s);
  { const c = cutAtBoundary(s, MAX_SCAN_CHARS); if (c.cut) s = c.text + " [truncated]"; }
  s = s.replace(LONG_RUN, (m) => (SEPARATOR_ONLY.test(m) ? m.slice(0, 3) : REDACTED));
  // A pass runs only when the text holds the characters it needs (a cheap native search), so ordinary text costs a few searches, not thirty scans.
  const lc = s.toLowerCase();
  const has = (x: string) => lc.includes(x);
  let out = s;
  if (has("/home") || has("users")) out = out.replace(HOME_PATHS, "<home>");
  if (has("~")) out = out.replace(TILDE_USER, "<home>");
  if (has("://")) out = out.replace(WEBHOOK_URL, REDACTED).replace(URL_PASSWORD, `$1${REDACTED}$2`);
  if (has("cookie")) out = out.replace(COOKIE_HEADER, (m) => m.slice(0, m.indexOf(":") + 1) + ` ${REDACTED}`);
  for (const [gate, p] of TEXT_PATTERNS) {
    if (gate !== "" && !has(gate)) continue;
    // A count of tokens (max_tokens=4096, prompt_tokens=12) is a number, not a credential: a name in the plural holding only digits stays.
    out = gate === "=" ? out.replace(p, (m) => (COUNT_OF_TOKENS.test(m) ? m : REDACTED)) : out.replace(p, REDACTED);
  }
  if (has(":") || has("=")) out = out.replace(NAMED_SECRET, (m, name: string, value: string) => (HOLDS_NO_SECRET.test(value.replace(/\\/g, "")) ? m : name + REDACTED));
  if (has("--")) out = out.replace(FLAG_WITH_VALUE, (m, flag: string, ws: string, value: string) => (isSecretKey(flag.slice(2), value) && !HOLDS_NO_SECRET.test(value) ? flag + ws + REDACTED : m));
  if (has("-p")) out = out.replace(SHORT_PASSWORD_FLAG, `$1-p${REDACTED}`);
  if (has("-u")) out = out.replace(CURL_USER, `$1${REDACTED}`);
  if (has("@")) out = out.replace(EMAIL, "<email>").replace(PROMPT, "<user@host>");
  return out;
}

/**
 * A secret split across two fields (the first half in one string, the rest in the next) passes a scan of each field alone. After the
 * fields are redacted one by one, the strings of an object are also scanned joined end to end, in order; a window of up to four
 * neighbouring strings that redacts differently joined than apart is replaced whole. Work is bounded: at most 400 strings and
 * MAX_SCAN_CHARS characters are joined, so the cost stays linear in the size of the event.
 */
const JOIN_LEAVES_MAX = 400;
const JOIN_WINDOW = 4;
function redactJoined(root: unknown): unknown {
  const leaves: { holder: any; key: string | number; text: string }[] = [];
  let chars = 0;
  const collect = (v: any, depth: number) => {
    if (depth > 12 || leaves.length >= JOIN_LEAVES_MAX || chars >= MAX_SCAN_CHARS || v === null || typeof v !== "object") return;
    for (const k of Object.keys(v)) {
      const x = v[k];
      if (typeof x === "string") { if (x !== REDACTED && leaves.length < JOIN_LEAVES_MAX && chars < MAX_SCAN_CHARS) { leaves.push({ holder: v, key: k, text: x }); chars += x.length; } }
      else collect(x, depth + 1);
    }
  };
  collect(root, 0);
  if (leaves.length < 2) return root;
  const joined = leaves.map((l) => l.text).join("");
  if (redactText(joined) === joined) return root; // nothing in the joined text is a secret that was not one alone
  for (let i = 0; i < leaves.length - 1; i++) {
    for (let w = 2; w <= JOIN_WINDOW && i + w <= leaves.length; w++) {
      const win = leaves.slice(i, i + w);
      const text = win.map((l) => l.text).join("");
      if (redactText(text) === text || !win.every((l) => redactText(l.text) === l.text)) continue; // only pieces that were each clean alone
      // The smallest window that is a secret is replaced whole. The secret may run on into the next strings, so every following string
      // made only of key characters (letters, digits, underscore, hyphen) goes with it: a neighbouring plain word can be caught by this,
      // which is the safe side; a string with a space or any other character ends the run.
      let end = i + w;
      while (end < leaves.length && /[A-Za-z0-9_-]$/.test(leaves[end - 1].text) && /^[A-Za-z0-9_-]+$/.test(leaves[end].text)) end++;
      for (const l of leaves.slice(i, end)) l.holder[l.key] = REDACTED;
      i = end - 1;
      break;
    }
  }
  return root;
}

export function redactValue(v: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (depth === 0 && v !== null && typeof v === "object") return redactJoined(redactValueInner(v, 0, seen));
  return redactValueInner(v, depth, seen);
}

function redactValueInner(v: unknown, depth: number, seen: WeakSet<object>): unknown {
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
