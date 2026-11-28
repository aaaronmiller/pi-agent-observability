// Finding 3: record content is hostile. The screen builds markup only from escaped text, never from innerHTML
// fed by a record; the views server sends a content security policy and nosniff on every response.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnv, freePort, until } from "./harness";
import { createViewsServer } from "../apps/observability/views-server";

const PUBLIC = process.env.OBS_PUBLIC_DIR ?? join(import.meta.dir, "..", "apps/observability/public");
const files = readdirSync(PUBLIC).filter((f) => f.endsWith(".js") || f.endsWith(".html"));

test("no script or page in the screen feeds innerHTML, outerHTML, insertAdjacentHTML or document.write with anything but a constant", () => {
  const bad: string[] = [];
  for (const f of files) {
    if (f === "dom.js") continue; // the one place that parses escaped text; it holds no such sink (checked below)
    const lines = readFileSync(join(PUBLIC, f), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!/(innerHTML|outerHTML|insertAdjacentHTML|document\.write)/.test(line)) return;
      if (/^\s*(\/\/|\*)/.test(line)) return;
      const constant = /(\.innerHTML|\.outerHTML)\s*=\s*(""|''|"[^"$`]*"|'[^'$`]*')\s*;/.test(line);
      if (!constant) bad.push(`${f}:${i + 1}`);
    });
  }
  expect(bad).toEqual([]);
});

test("the shared rendering helper uses no HTML-string sink", () => {
  const code = readFileSync(join(PUBLIC, "dom.js"), "utf8").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  expect(code).not.toMatch(/\.(innerHTML|outerHTML)\b|insertAdjacentHTML|document\.write/);
});

test("the page has no inline event handler and no inline script", () => {
  for (const f of files) {
    const src = readFileSync(join(PUBLIC, f), "utf8");
    expect(src, f).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
    if (f.endsWith(".html")) expect(src).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
  }
});

function loadHelper() {
  const win: any = {};
  const g: any = { window: win, document: { addEventListener() {} }, Element: class {}, DOMParser: class {} };
  new Function("window", "document", "Element", "DOMParser", readFileSync(join(PUBLIC, "dom.js"), "utf8"))(win, g.document, g.Element, g.DOMParser);
  return win.OBSDOM;
}

test("a hostile model, pool, type or reason is escaped to text by the html tag", () => {
  const { html, joinSafe } = loadHelper();
  const evil = '<svg onload=alert(1)>"\'`';
  for (const field of ["model", "pool", "type", "reason"]) {
    const out = html`<span class="pill ${evil}" title="${evil}">${evil}</span><i>${field}</i>`.s;
    expect(out, field).not.toContain("<svg");
    expect(out, field).not.toMatch(/onload=alert\(1\)>/);
    expect(out).toContain("&lt;svg onload=alert(1)&gt;");
    expect(out).not.toMatch(/title="[^"]*"[^>]*"/); // the quote cannot close an attribute
  }
  // a nested fragment is not escaped twice; a plain string that looks like markup is
  const nested = html`<b>${html`<i>x</i>`}</b>`.s;
  expect(nested).toBe("<b><i>x</i></b>");
  expect(html`${"<i>x</i>"}`.s).toBe("&lt;i&gt;x&lt;/i&gt;");
  expect(joinSafe([html`<a>${evil}</a>`, html`<a>2</a>`], " ").s).not.toContain("<svg");
});

let server: { stop(f?: boolean): void; port: number };
beforeAll(() => { server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: createViewsServer({ eventsUrl: "http://127.0.0.1:1" }).fetch }) as any; });
afterAll(() => server?.stop(true));

test("every views response carries a content security policy without inline script, and nosniff", async () => {
  for (const path of ["/", "/app.js", "/nothing.js", "/..%2f..%2fserver.ts", "/sessions"]) {
    const r = await fetch(`http://127.0.0.1:${server.port}${path}`);
    expect(r.headers.get("x-content-type-options"), path).toBe("nosniff");
    const csp = r.headers.get("content-security-policy") ?? "";
    expect(csp, path).toContain("script-src 'self'");
    expect(/script-src[^;]*unsafe-inline/.test(csp), path).toBe(false);
    expect(csp, path).toContain("object-src 'none'");
  }
}, 60_000);

test("the events server also sends nosniff on a refusal and on a normal answer", async () => {
  const d = mkdtempSync(join(tmpdir(), "obs-xss-"));
  const port = freePort();
  const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "apps/observability/server.ts")], { stdout: "ignore", stderr: "ignore", env: testEnv(d, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: "xss-test-token-1234567890" }) });
  try {
    const base = `http://127.0.0.1:${port}`;
    await until(async () => (await fetch(`${base}/health`)).ok);
    for (const path of ["/health", "/sessions", "/nope"]) expect((await fetch(base + path)).headers.get("x-content-type-options"), path).toBe("nosniff");
  } finally { proc.kill(); rmSync(d, { recursive: true, force: true }); }
}, 60_000);
