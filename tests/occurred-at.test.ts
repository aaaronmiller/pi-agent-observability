// Finding 9: occurred_at is a strict RFC 3339 time with an offset (contract: the times of the open standard the envelope follows, REQ-165).
import { expect, test } from "bun:test";
import { ENVELOPE_VERSION, validateEvent } from "../shared/envelope";

const ev = (occurred_at: unknown) => ({ envelope_version: ENVELOPE_VERSION, producer_id: "p", producer_epoch: 1, seq: 1, source: "harness-a", machine_id: "machine-a", occurred_at, kind: "discovery", name: "x", payload: {} });

test("RFC 3339 times with a Z or a numeric offset are accepted", () => {
  for (const t of ["2026-11-27T10:00:00Z", "2026-11-27T10:00:00.123Z", "2026-11-27T10:00:00.123456789+05:30", "2026-11-27T10:00:00-08:00", "2024-02-29T23:59:59Z"]) {
    expect(validateEvent(ev(t)).ok, t).toBe(true);
  }
});

test("anything else Date.parse would take is refused", () => {
  for (const t of ["2026-11-27", "Nov 27 2026", "2026-11-27T10:00:00", "2026-11-27 10:00:00Z", "2026-11-27T10:00:00+0530", "2026-11-27T10:00Z", "2026-13-01T00:00:00Z", "2026-02-30T00:00:00Z", "2025-02-29T00:00:00Z", "2026-11-27T24:00:00Z", "2026-11-27T10:60:00Z", "2026-11-27t10:00:00z", " 2026-11-27T10:00:00Z", "2026-11-27T10:00:00Z ", "0", "1700000000", "2026-11-27T10:00:00+25:00", "2026-11-27T10:00:00.Z", "12/31/2026", "Fri, 27 Nov 2026 10:00:00 GMT"]) {
    const r = validateEvent(ev(t));
    expect(r.ok, t).toBe(false);
    if (!r.ok) expect(r.detail).toContain("occurred_at");
  }
});
