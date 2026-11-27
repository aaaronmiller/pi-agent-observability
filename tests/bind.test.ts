import { describe, expect, test } from "bun:test";
import { createAccess, checkBind } from "../apps/observability/access";

describe("bind and origin", () => {
  test("with no token configured the bind is loopback only; a wider bind refuses to start and says why", () => {
    expect(checkBind("127.0.0.1", null).ok).toBe(true);
    expect(checkBind("::1", null).ok).toBe(true);
    const r = checkBind("0.0.0.0", null);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("token");
    expect(checkBind(["192", "0", "2", "10"].join("."), null).ok).toBe(false);
  });
  test("a wider bind with an explicitly configured token reaches the login check", () => {
    expect(checkBind("0.0.0.0", "fixture-token-0000000000000000").ok).toBe(true);
  });
  test("a generated token does not count as configured", () => {
    expect(checkBind("0.0.0.0", "", { generated: true }).ok).toBe(false);
    expect(checkBind("0.0.0.0", "x".repeat(20), { generated: true }).ok).toBe(false);
  });
  test("a very short configured token is refused for a wider bind", () => {
    expect(checkBind("0.0.0.0", "abc").ok).toBe(false);
  });
  test("cross-origin requests from another origin are refused; same origin passes; no Origin passes", () => {
    const a = createAccess({ token: "fixture-token-0000000000000000" });
    const mk = (origin?: string) => new Request("http://127.0.0.1:43190/sessions", { headers: { Host: "127.0.0.1:43190", ...(origin ? { Origin: origin } : {}) } });
    expect(a.originOk(mk("http://evil.example"))).toBe(false);
    expect(a.originOk(mk("http://127.0.0.1:43190"))).toBe(true);
    expect(a.originOk(mk())).toBe(true);
  });
  test("the preflight answer names no wildcard origin", () => {
    const res = createAccess({ token: "fixture-token-0000000000000000" }).preflight();
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
  test("a Host header that is not loopback is refused when bound to loopback", () => {
    const a = createAccess({ token: "fixture-token-0000000000000000", loopbackOnly: true });
    expect(a.hostOk(new Request("http://127.0.0.1:43190/", { headers: { Host: "evil.example" } }))).toBe(false);
    expect(a.hostOk(new Request("http://127.0.0.1:43190/", { headers: { Host: "localhost:43190" } }))).toBe(true);
  });
});
