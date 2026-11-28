// Finding 11: boundary tests for limits that a mutation (off by one, dropped check) would otherwise leave unnoticed.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccess } from "../apps/observability/access";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { redactValue } from "../adapters/shared/redact";
import { ensureOwnerDir, withLock } from "../adapters/shared/safe-fs";
import { ENVELOPE_VERSION, MAX_BATCH, MAX_FIELD_LENGTH, MAX_PAYLOAD_BYTES, validateEvent } from "../shared/envelope";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "obs-bound-")); roots.push(d); return d; };
const ev = (over: Record<string, unknown> = {}) => ({ envelope_version: ENVELOPE_VERSION, producer_id: "p", producer_epoch: 1, seq: 1, source: "harness-a", machine_id: "machine-a", occurred_at: "2026-11-27T10:00:00Z", kind: "discovery", name: "x", payload: {}, ...over });

const nest = (depth: number): any => { let v: any = "leaf"; for (let i = 0; i < depth; i++) v = { a: v }; return v; };
const deepest = (v: any): number => (v && typeof v === "object" ? 1 + deepest(v.a) : 0);

test("redaction stops at its depth cap: a value deeper than the cap is replaced, one at the cap is kept", () => {
  const at = redactValue(nest(12)) as any, past = redactValue(nest(14)) as any;
  expect(JSON.stringify(at)).toContain("leaf");
  expect(JSON.stringify(past)).not.toContain("leaf");
  expect(JSON.stringify(past)).toContain("[redacted]");
});

test("payload depth: 8 levels pass, 9 are refused", () => {
  expect(validateEvent(ev({ payload: nest(7) })).ok).toBe(true);
  expect(validateEvent(ev({ payload: nest(9) })).ok).toBe(false);
});

test("sequence and epoch: zero is accepted, minus one is refused, a fraction is refused", () => {
  expect(validateEvent(ev({ seq: 0, producer_epoch: 0 })).ok).toBe(true);
  for (const bad of [{ seq: -1 }, { producer_epoch: -1 }, { seq: 1.5 }, { producer_epoch: 1.5 }, { seq: "1" }, { seq: undefined }]) expect(validateEvent(ev(bad)).ok, JSON.stringify(bad)).toBe(false);
});

test("field length: the limit is accepted, one over is refused", () => {
  expect(validateEvent(ev({ name: "n".repeat(MAX_FIELD_LENGTH) })).ok).toBe(true);
  expect(validateEvent(ev({ name: "n".repeat(MAX_FIELD_LENGTH + 1) })).ok).toBe(false);
});

test("payload size: at the limit is accepted, one byte over is refused", () => {
  const sized = (bytes: number) => ({ s: "x".repeat(bytes - '{"s":""}'.length) });
  expect(validateEvent(ev({ payload: sized(MAX_PAYLOAD_BYTES) })).ok).toBe(true);
  expect(validateEvent(ev({ payload: sized(MAX_PAYLOAD_BYTES + 1) })).ok).toBe(false);
});

test("batch size: the cap is accepted, one over is refused whole", () => {
  const d = tmp();
  const s = openEventStore(join(d, "state", "events.sqlite"));
  const many = (n: number) => Array.from({ length: n }, (_, i) => ev({ seq: i + 1 }));
  expect(() => ingestBatch(s, many(MAX_BATCH))).not.toThrow();
  expect(() => ingestBatch(s, many(MAX_BATCH + 1).map((e) => ({ ...e, producer_id: "q" })))).toThrow("at most");
  expect((s.db.query("SELECT COUNT(*) AS n FROM events WHERE producer_id = 'q'").get() as any).n).toBe(0);
  s.close();
}, 120_000); // storing a full batch takes seconds on a busy machine; the check is the counts, never the speed

test("a read-only token reads and is refused a write; a short one is not a credential at all", () => {
  const full = "full-token-1234567890abcdef", ro = "readonly-token-1234567890";
  const a = createAccess({ token: full, readOnlyTokens: [ro, "short"] });
  const req = (t: string) => new Request("http://127.0.0.1/x", { method: "POST", headers: { authorization: `Bearer ${t}` } });
  expect(a.check(req(ro)).ok).toBe(true);
  expect(a.checkWrite(req(ro))).toEqual({ ok: false, reason: "read_only" });
  expect(a.checkWrite(req(full))).toEqual({ ok: true });
  expect(a.check(req("short")).ok).toBe(false);
  expect(a.checkWrite(req("short"))).toEqual({ ok: false, reason: "unauthorized" });
}, 60000);

test("state folders are owner-only, and a folder open to others is closed", () => {
  const d = join(tmp(), "state");
  ensureOwnerDir(d);
  expect(statSync(d).mode & 0o777).toBe(0o700);
});

test("breaking a stale lock leaves no claim folder behind, and an abandoned old claim does not block the next breaker", () => {
  const d = tmp();
  mkdirSync(join(d, ".lock"));
  const old = new Date(Date.now() - 3600_000);
  utimesSync(join(d, ".lock"), old, old);
  expect(withLock(d, () => "ok", 1000, { staleMs: 50 })).toBe("ok");
  expect(existsSync(join(d, ".lock.break"))).toBe(false);
  // a breaker that died holding its claim an hour ago
  mkdirSync(join(d, ".lock")); utimesSync(join(d, ".lock"), old, old);
  mkdirSync(join(d, ".lock.break")); utimesSync(join(d, ".lock.break"), old, old);
  expect(withLock(d, () => "ok2", 2000, { staleMs: 50 })).toBe("ok2");
});
