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

// Second review, finding 8: one policy decides the allowed Host values and the least token length, for every server and every bind.
import { bindPolicy, hostAllowed, isLoopbackAddress, MIN_TOKEN_LENGTH } from "../apps/observability/access";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnv } from "./harness";

const LONG = "x".repeat(MIN_TOKEN_LENGTH + 4);
const hostReq = (host: string | null) => new Request("http://127.0.0.1/", host === null ? {} : { headers: { Host: host } });

describe("one bind policy", () => {
  test("every spelling of the loopback address is loopback, and only those", () => {
    for (const a of ["127.0.0.1", "localhost", "::1", "[::1]", "LOCALHOST"]) expect(isLoopbackAddress(a), a).toBe(true);
    for (const a of ["0.0.0.0", "::", "[::]", ["192", "0", "2", "1"].join("."), ["127", "0", "0", "2"].join("."), "example.test", ""]) expect(isLoopbackAddress(a), a).toBe(false);
  });
  test("a loopback bind checks the Host header for every spelling of the address, including [::1]", () => {
    for (const a of ["127.0.0.1", "localhost", "::1", "[::1]"]) {
      const p = bindPolicy(a, null);
      expect(p.ok, a).toBe(true);
      expect(p.loopback, a).toBe(true);
      expect(hostAllowed(hostReq("evil.example"), p.loopback), a).toBe(false);
      expect(hostAllowed(hostReq("127.0.0.1:43190"), p.loopback)).toBe(true);
      expect(hostAllowed(hostReq("[::1]:43190"), p.loopback)).toBe(true);
      expect(hostAllowed(hostReq("localhost"), p.loopback)).toBe(true);
    }
  });
  test("a request with no Host header is refused on a loopback bind", () => {
    expect(hostAllowed(hostReq(null), true)).toBe(false);
  });
  test("a token shorter than the least length is refused on every bind, loopback too", () => {
    for (const a of ["127.0.0.1", "[::1]", "localhost", "0.0.0.0"]) {
      expect(bindPolicy(a, "short").ok, a).toBe(false);
      expect(bindPolicy(a, LONG).ok, a).toBe(true);
    }
  });
  test("a non-loopback bind needs a configured token of the least length", () => {
    expect(bindPolicy("0.0.0.0", null).ok).toBe(false);
    expect(bindPolicy("0.0.0.0", LONG).ok).toBe(true);
    expect(bindPolicy("0.0.0.0", LONG).loopback).toBe(false);
  });
  test("the views part refuses a widened bind without a configured token", () => {
    const d = mkdtempSync(join(tmpdir(), "obs-bindviews-"));
    try {
      const base = { ...testEnv(d), OBS_VIEWS_PORT: "0" } as Record<string, string>;
      const r = spawnSync("bun", ["run", join(import.meta.dir, "..", "apps/observability/views-server.ts")], { env: { ...base, OBS_VIEWS_HOST: "0.0.0.0" }, encoding: "utf8", timeout: 15000 });
      expect(r.status).not.toBe(0);
      expect(r.stderr + r.stdout).toContain("token");
      const s = spawnSync("bun", ["run", join(import.meta.dir, "..", "apps/observability/views-server.ts")], { env: { ...base, OBS_VIEWS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: "short" }, encoding: "utf8", timeout: 15000 });
      expect(s.status).not.toBe(0);
    } finally { rmSync(d, { recursive: true, force: true }); }
  }, 60_000);
});
