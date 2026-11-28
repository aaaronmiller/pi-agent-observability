import { describe, expect, test } from "bun:test";
import { redactText, redactValue, REDACTED } from "../adapters/shared/redact";

// Every shape is assembled from parts so no tracked file holds a flaggable string.
const j = (...p: string[]) => p.join("");
const A = (n: number, c = "A") => c.repeat(n);
const SHAPES: Record<string, string> = {
  sk: j("s", "k-", A(10), "b".repeat(12)),
  sk_proj: j("s", "k-pr", "oj-", A(24, "z")),
  pk: j("p", "k-", A(20)),
  github_classic: j("gh", "p_", A(24, "a")),
  github_oauth: j("gh", "o_", A(24, "b")),
  github_fine: j("github", "_pat_", A(24, "c")),
  slack: j("xo", "xb-", "1234567890", "-abcdef"),
  aws: j("AK", "IA", "ABCDEFGHIJKLMNOP"),
  google: j("AI", "za", A(35, "d")),
  jwt: j("ey", "J", A(12, "h"), ".", j("ey", "J", A(12, "p")), ".", A(10, "s")),
  made_up_prefixed: j("test", "key_", A(20, "q")),
  bearer: j("Bear", "er ", A(24, "t")),
  auth_header: j("Author", "ization: Basic ", A(16, "u")),
  env_line: j("MY_API_", "KEY=", A(18, "v")),
  env_token: j("GH_TO", "KEN=", A(18, "w")),
  env_password: j("DB_PASS", "WORD=", "hunter22hunter22"),
  pem: j("-----BEGIN ", "PRIV", "ATE KE", "Y-----\nMIIabc\n-----END ", "PRIV", "ATE KE", "Y-----"),
};
const U = j("ali", "ce");
const H = j("/", "home");
const M = j("/", "Users");
const PATHS: Record<string, string> = {
  plain: `${H}/${U}/work/file.ts`,
  mac: `${M}/${U}/work/file.ts`,
  windows: `C:\\Users\\${U}\\work\\file.ts`,
  windows_slash: `C:/Users/${U}/work/file.ts`,
  bracketed: `[${H}/${U}/work/file.ts]`,
  parenthesised: `(${H}/${U}/work/file.ts)`,
  backticked: `\`${H}/${U}/work/file.ts\``,
  quoted: `"${H}/${U}/work/file.ts"`,
  file_url: `file://${H}/${U}/work/file.ts`,
  file_url_mac: `file://${M}/${U}/work/file.ts`,
  bare_root: `at ${H}/${U}`,
};
const SECRET_KEYS = [
  j("pass", "word"), j("pass", "wd"), "secret", j("client_", "secret"), j("api", "_key"), j("api", "Key"), j("apik", "ey"),
  "authorization", "auth", j("auth", "Token"), "credential", j("private", "_key"), "cookie",
  "token", j("access_", "token"), j("refresh", "_token"), j("id-", "token"), j("github", "Token"), j("accessT", "oken"),
  j("token", "Value"), j("session", "_token_x"),
];
const KEEP: Record<string, unknown> = { total_tokens: 12, input_tokens: 3, output_tokens: 4, max_tokens: 9, tokens: 5, prompt_tokens: 1, token_count: 7, note: "ordinary" };

const text = (s: string) => `before ${s} after`;

describe("redaction regression table", () => {
  for (const [name, s] of Object.entries(SHAPES)) {
    test(`text shape ${name} is removed`, () => {
      const out = redactText(text(s));
      expect(out).toContain(REDACTED);
      expect(out).not.toContain(s.split("\n")[0].slice(-14));
    });
    test(`shape ${name} is removed from nested objects, arrays and keys`, () => {
      const out = JSON.stringify(redactValue({ a: { b: [text(s), { c: [[text(s)]] }] }, [s]: "v", list: [s] }));
      const probe = s.split("\n")[0].slice(-14);
      expect(out).not.toContain(probe);
      expect(out).toContain(REDACTED);
    });
  }
  for (const [name, p] of Object.entries(PATHS)) {
    test(`home path ${name} loses the user name`, () => {
      expect(redactText(p)).not.toContain(U);
      const out = JSON.stringify(redactValue({ x: [{ y: p }], [p]: 1 }));
      expect(out).not.toContain(U);
    });
  }
  for (const k of SECRET_KEYS) {
    test(`value under key ${k} is redacted whatever its type`, () => {
      for (const v of ["plain", 12345, true, { inner: "x", more: ["y"] }, ["a", "b"]]) {
        const out = redactValue({ n: { [k]: v } }) as any;
        expect(out.n[k]).toBe(REDACTED);
      }
    });
  }
  test("counts named with token are kept", () => {
    const out = redactValue({ usage: KEEP }) as any;
    expect(out.usage).toEqual(KEEP);
  });
  // Second review, finding 4: a count name holds no credential, so its string is kept as data; a key-shaped string is still caught by its shape,
  // and the Reading layer never labels a non-numeric value observed (tests/reading-observed.test.ts).
  test("a string under a count-like name is kept, and a key-shaped one is still removed by its shape", () => {
    const out = redactValue({ total_tokens: "55", token_limit: SHAPES.sk }) as any;
    expect(out.total_tokens).toBe("55");
    expect(JSON.stringify(out)).not.toContain(SHAPES.sk.slice(-14));
  });
  test("Error, Map and Set contents are scanned, not dropped or passed through", () => {
    const s = SHAPES.sk;
    const probe = s.slice(-14);
    const out = JSON.stringify(redactValue({ e: new Error(text(s)), m: new Map([["k", text(s)]]), t: new Set([text(s)]) }));
    expect(out).not.toContain(probe);
  });
  test("deep and cyclic values do not throw and do not leak", () => {
    let deep: any = { v: SHAPES.sk };
    for (let i = 0; i < 30; i++) deep = { d: deep };
    expect(JSON.stringify(redactValue(deep))).not.toContain(SHAPES.sk.slice(-14));
    const c: any = { s: SHAPES.sk }; c.self = c;
    expect(JSON.stringify(redactValue(c))).not.toContain(SHAPES.sk.slice(-14));
  });
  test("repeated calls give the same answer (no sticky regular-expression state)", () => {
    for (let i = 0; i < 4; i++) expect(redactText(SHAPES.jwt)).toBe(REDACTED);
  });
});
