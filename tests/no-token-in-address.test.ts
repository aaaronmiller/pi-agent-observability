import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { createAccess } from "../apps/observability/access";

const secrets = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/secrets.json"), "utf8"));
const T = secrets.token;
const req = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  new Request(`http://127.0.0.1:43190${path}`, { method, headers: { Host: "127.0.0.1:43190", ...headers } });

describe("no token in an address", () => {
  test("a request whose only credential is a token query value is refused", () => {
    const a = createAccess({ token: T });
    expect(a.check(req(`/sessions?token=${T}`)).ok).toBe(false);
  });
  test("a bearer header is accepted", () => {
    expect(createAccess({ token: T }).check(req("/sessions", { Authorization: `Bearer ${T}` })).ok).toBe(true);
  });
  test("a login request sets a session cookie once and the cookie then authenticates; the cookie never holds the token", () => {
    const a = createAccess({ token: T });
    const res = a.login(req("/login", { Authorization: `Bearer ${T}` }, "POST"));
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).not.toContain(T);
    const sid = /obs_session=([^;]+)/.exec(cookie)?.[1] ?? "";
    expect(a.check(req("/sessions", { Cookie: `obs_session=${sid}` })).ok).toBe(true);
    expect(a.check(req("/sessions", { Cookie: "obs_session=forged" })).ok).toBe(false);
  });
  test("a login with a wrong token is refused and sets no cookie", () => {
    const res = createAccess({ token: T }).login(req("/login", { Authorization: "Bearer wrong" }, "POST"));
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
  });
  test("no token configured: nothing authenticates", () => {
    expect(createAccess({ token: null }).check(req("/sessions", { Authorization: "Bearer anything" })).ok).toBe(false);
  });
  test("the start banner holds no token and no address carrying one", () => {
    const a = createAccess({ token: T });
    const banner = a.banner({ host: "127.0.0.1", port: 43190, storePath: "store-fixture" });
    expect(banner).not.toContain(T);
    expect(banner).not.toContain("token=");
  });
  test("the tracked server source has no printed token and no token query handling", () => {
    const src = readFileSync(join(import.meta.dir, "../apps/observability/server.ts"), "utf8");
    expect(src).not.toMatch(/searchParams\.get\("token"\)/);
    expect(src).not.toMatch(/\?token=/);
    expect(src).not.toMatch(/console\.log\([^)]*AUTH_TOKEN/);
    const app = readFileSync(join(import.meta.dir, "../apps/observability/public/app.js"), "utf8");
    expect(app).not.toMatch(/get\("token"\)/);
  });
});
