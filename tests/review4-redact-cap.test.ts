// Review 4, security review: nothing past the scan cap is passed on, and a secret cut by the cap leaves no half behind.
import { describe, expect, test } from "bun:test";
import { MAX_SCAN_CHARS, cutAtBoundary, redactText, redactValue } from "../adapters/shared/redact";
import { truncateArgs } from "../adapters/claude-code";

const alnum = (n: number) => "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789".repeat(Math.ceil(n / 36)).slice(0, n);
const shapes: [string, string][] = [
  ["sk", "s" + "k-" + alnum(30)], ["github", "gh" + "p_" + alnum(36)], ["npm", "n" + "pm_" + alnum(36)], ["hf", "h" + "f_" + alnum(34)],
  ["aws", "AK" + "IA" + "ABCDEFGHIJKLMNOP"], ["bearer", "Bearer " + alnum(40)], ["glpat", "gl" + "pat-" + alnum(24)],
  ["named", "API_TOK" + "EN=" + alnum(30)], ["jwt", "ey" + "J" + alnum(14) + "." + alnum(14) + "." + alnum(10)],
];

describe("secrets around the scan cap", () => {
  for (const [name, secret] of shapes) {
    test(`${name}: wholly before, straddling and wholly after the cap, none of it survives`, () => {
      for (const offset of [-secret.length - 5, -secret.length + 1, -Math.floor(secret.length / 2), -12, -3, 0, 1, 40]) {
        const pad = MAX_SCAN_CHARS + offset;
        const text = " ".repeat(pad > 0 ? 0 : 0) + "x ".repeat(Math.floor(pad / 2)) + secret + " tail words";
        const out = redactText(text);
        const half = secret.slice(secret.length > 20 ? 6 : 3, secret.length > 20 ? 18 : 12); // a piece from the inside of the secret
        expect(out).not.toContain(secret);
        expect(out).not.toContain(half);
        expect(out.length).toBeLessThan(MAX_SCAN_CHARS + 64);
      }
    });
  }
  test("text past the cap is dropped, with a marker, never passed unscanned", () => {
    const text = "word ".repeat(MAX_SCAN_CHARS / 5 + 100) + "s" + "k-" + alnum(30);
    const out = redactText(text);
    expect(out).toContain("[truncated]");
    expect(out).not.toContain(alnum(30));
  });
  test("a key cut in two by the cap keeps neither half: the partial last word goes", () => {
    const secret = "s" + "k-" + alnum(30);
    const text = "x ".repeat((MAX_SCAN_CHARS - 10) / 2) + secret;      // the cap falls ten characters into the secret
    const out = redactText(text);
    expect(out).not.toContain("k-" + alnum(5));
  });
  test("cutAtBoundary: no cut under the limit, a cut at a space keeps the words, a cut inside a word drops the word", () => {
    expect(cutAtBoundary("abc def", 20)).toEqual({ text: "abc def", cut: false });
    expect(cutAtBoundary("abc def ghi", 7)).toEqual({ text: "abc def", cut: true });
    expect(cutAtBoundary("abc defghi", 7)).toEqual({ text: "abc ", cut: true });
  });
});

describe("every shape the patterns caught is still caught, alone and inside values", () => {
  for (const [name, secret] of shapes) {
    test(name, () => {
      expect(redactText(`here: ${secret} done`)).not.toContain(alnum(14));
      expect(JSON.stringify(redactValue({ note: `x ${secret}` }))).not.toContain(alnum(14));
    });
  }
});

describe("arguments cut before redaction keep no half of a secret", () => {
  test("a key straddling the 2000 character cut is not half kept", () => {
    const secret = "s" + "k-" + alnum(30);
    const { args } = truncateArgs({ content: "x ".repeat(997) + "y" + secret });   // the cut falls inside the secret
    expect(JSON.stringify(args)).not.toContain("k-" + alnum(4));
    expect((args as any).content.length).toBeLessThanOrEqual(2000);
  });
});
