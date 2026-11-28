// Review 3, finding 7: more shapes of secret and personal text are removed, and harmless figures and model names are kept.
// Every secret-shaped value is built from parts, so this file holds no credential.
import { expect, test } from "bun:test";
import { redactText, redactValue, REDACTED } from "../adapters/shared/redact";

const T = "~";
const AT = "@";
const PW = ["hun", "ter", "2-pw"].join("");
const TOK = ["fix", "tok", "0123", "abcdef", "7890"].join("");
const gone = (text: string, ...secrets: string[]) => { const out = redactText(text); for (const s of secrets) expect(out, text).not.toContain(s); return out; };

test("Cookie and Set-Cookie header values are removed to the end of the line", () => {
  gone(`Cookie: session=${TOK}; theme=dark`, TOK);
  gone(`set-cookie: sid=${TOK}; Path=/; HttpOnly\nnext line`, TOK);
  expect(redactText(`Set-Cookie: sid=${TOK}\nkept line`)).toContain("kept line");
  gone(`curl -H 'Cookie: a=${TOK}' https://example.test`, TOK);
});

test("pwd= is removed, as are --token X, --password X and -pX", () => {
  gone(`mysql --pwd=${PW} db`, PW);
  gone(`login pwd=${PW}`, PW);
  gone(`tool --token ${TOK} run`, TOK);
  gone(`tool --password ${PW} --verbose`, PW);
  gone(`tool --api-key ${TOK}`, TOK);
  gone(`mysql -u root -p${PW} mydb`, PW);
  expect(redactText("tool --token-count 5 --verbose")).toBe("tool --token-count 5 --verbose");
  expect(redactText("ssh -p22 host && grep -p x")).toBe("ssh -p22 host && grep -p x");
  expect(redactText("mkdir -p /tmp/x && mkdir -p/tmp/y")).toBe("mkdir -p /tmp/x && mkdir -p/tmp/y");
});

test("curl -u user:pw is removed, git push -u origin is not", () => {
  gone(`curl -u alice:${PW} https://example.test/api`, PW);
  gone(`curl --user alice:${PW} https://example.test/api`, PW);
  gone(`curl -u "alice:${PW}" https://example.test`, PW);
  expect(redactText("git push -u origin main")).toBe("git push -u origin main");
});

test("a secret inside JSON that is itself inside a JSON string is removed", () => {
  const inner = JSON.stringify({ password: PW, note: "fine" });
  const outer = JSON.stringify({ tool_input: inner });
  gone(outer, PW);
  const twice = JSON.stringify({ wrapped: outer });
  gone(twice, PW);
  expect(redactText(outer)).toContain("fine");
});

test("chat webhook addresses are removed", () => {
  const slack = ["https://hooks.slack.", "com/services/", "T0AAAA", "/B0BBBB/", "fixhook0123456789abcdef"].join("");
  const discord = ["https://discord.", "com/api/webhooks/", "123456789012345678/", "fixhook0123456789abcdefABCDEF"].join("");
  const teams = ["https://example.webhook.office.", "com/webhookb2/", "fixhook0123456789abcdef"].join("");
  for (const u of [slack, discord, teams]) { const out = gone(`post to ${u} now`, u.split("/").slice(-1)[0]); expect(out).toContain("now"); }
  expect(redactText("see https://example.test/docs for more")).toBe("see https://example.test/docs for more");
});

test("email addresses, user@host prompts and ~user are removed", () => {
  gone(`write to alice.smith+tag${AT}example.test please`, "alice.smith", "example.test");
  gone(`alice${AT}laptop:${T}$ ls -la`, "alice", "laptop");
  gone(`root${AT}build-box:/etc# cat x`, "build-box");
  gone("ls ~alice/projects", "alice");
  gone("cd ~bob", "bob");
  // kept: a git remote, a version spec, a bare tilde, a revision
  const remote = `git clone git${AT}github.example:org/repo.git`;
  expect(redactText(remote)).toBe(remote);
  expect(redactText("npm i lodash@4.17.21 react@18")).toBe("npm i lodash@4.17.21 react@18");
  expect(redactText(`cd ${T}/work && git diff HEAD~2 and ${T}/x`)).toBe(`cd ${T}/work && git diff HEAD~2 and ${T}/x`);
});

test("key names MY_PASS, gh_token, key and webhook_url are removed; harmless figures and model names stay", () => {
  const out = redactValue({ MY_PASS: PW, gh_token: TOK, key: TOK, webhook_url: "https://example.test/hook/abc", API_KEY: TOK }) as Record<string, unknown>;
  for (const [k, v] of Object.entries(out)) expect(v, k).toBe(REDACTED);
  const harmless = {
    tokens_per_second: 41.5, token_count: 120, max_tokens: 4096, duration_ms: 1250, elapsed_seconds: 12, input_tokens: 10, output_tokens: 20,
    key: 3, model: "claude-sonnet-5-5", provider: "anthropic", pass_rate: 0.9, passed: 12, keyboard: "us", monkey: "x", turn_index: 4,
    models: ["gpt-4o-mini", "gemini-2.5-pro", "claude-opus-5"], note: "tokens per second held at 41 for 12 s",
  };
  expect(redactValue(harmless)).toEqual(harmless);
});
