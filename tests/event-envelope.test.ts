import { describe, expect, test } from "bun:test";
import { ENVELOPE_VERSION, KINDS, validateEvent } from "../shared/envelope";

const good = () => ({
  envelope_version: ENVELOPE_VERSION, producer_id: "producer-a", producer_epoch: 1, seq: 1,
  source: "harness-a", machine_id: "machine-a", occurred_at: "2026-11-27T10:00:00.000Z",
  kind: "discovery", name: "session.start", payload: { n: 1 },
});

describe("event envelope", () => {
  test("a complete event is valid and rebuilt defaults to false", () => {
    const r = validateEvent(good());
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.event.rebuilt).toBe(false); expect(r.unknownKind).toBe(false); }
  });

  test("each missing required field is invalid", () => {
    for (const f of ["producer_id", "producer_epoch", "seq", "source", "machine_id", "occurred_at", "kind", "name", "payload"]) {
      const e: Record<string, unknown> = good();
      delete e[f];
      const r = validateEvent(e);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.refusal_reason).toBe("invalid_event");
    }
  });

  test("machine_id is required and never empty", () => {
    expect(validateEvent({ ...good(), machine_id: "" }).ok).toBe(false);
  });

  test("a kind outside the seven is valid and flagged unknown", () => {
    expect(KINDS.length).toBe(7);
    const r = validateEvent({ ...good(), kind: "something-new" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.unknownKind).toBe(true);
  });

  test("an unknown or missing version is refused and names the source", () => {
    const u = validateEvent({ ...good(), envelope_version: "99" });
    expect(u.ok).toBe(false);
    if (!u.ok) { expect(u.refusal_reason).toBe("unknown_version"); expect(u.source).toBe("harness-a"); }
    const m = validateEvent({ ...good(), envelope_version: 5 });
    if (!m.ok) expect(m.refusal_reason).toBe("invalid_version");
    const none = (() => { const e: Record<string, unknown> = good(); delete e.envelope_version; return validateEvent(e); })();
    if (!none.ok) expect(none.refusal_reason).toBe("invalid_version");
    expect(none.ok).toBe(false);
  });

  test("hostile input is refused: unknown fields, bad numbers, oversize payload, non-objects", () => {
    expect(validateEvent({ ...good(), extra: 1 }).ok).toBe(false);
    expect(validateEvent({ ...good(), seq: -1 }).ok).toBe(false);
    expect(validateEvent({ ...good(), seq: 1.5 }).ok).toBe(false);
    expect(validateEvent({ ...good(), seq: Number.MAX_SAFE_INTEGER + 2 }).ok).toBe(false);
    expect(validateEvent({ ...good(), occurred_at: "not a time" }).ok).toBe(false);
    expect(validateEvent({ ...good(), payload: { big: "x".repeat(70000) } }).ok).toBe(false);
    expect(validateEvent({ ...good(), payload: [] }).ok).toBe(false);
    expect(validateEvent({ ...good(), producer_id: "a\u0000b" }).ok).toBe(false);
    expect(validateEvent(null).ok).toBe(false);
    expect(validateEvent("text").ok).toBe(false);
  });

  test("a refusal for a non-object names an unknown source, never a crash", () => {
    const r = validateEvent(42);
    if (!r.ok) expect(r.source).toBe("unknown");
  });
});
