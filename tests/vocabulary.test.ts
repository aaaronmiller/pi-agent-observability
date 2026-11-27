import { describe, expect, test } from "bun:test";
import { ENVELOPE_FIELDS, EVENT_NAMES, FIELD_NAMES, KIND_NAMES, STANDING } from "../shared/vocabulary";
import { KINDS } from "../shared/envelope";

describe("vocabulary", () => {
  test("lists the seven kinds, each proposed", () => {
    expect([...KIND_NAMES.map((k) => k.name)].sort()).toEqual([...KINDS].sort());
    for (const k of KIND_NAMES) expect(k.standing).toBe(STANDING);
  });
  test("every event name has one of the seven kinds and the standing proposed", () => {
    expect(EVENT_NAMES.length).toBeGreaterThan(10);
    for (const n of EVENT_NAMES) {
      expect((KINDS as readonly string[]).includes(n.kind)).toBe(true);
      expect(n.standing).toBe("proposed");
    }
    const names = EVENT_NAMES.map((n) => n.name);
    expect(new Set(names).size).toBe(names.length);
  });
  test("every field the envelope uses is in the field list", () => {
    for (const f of ENVELOPE_FIELDS) expect(FIELD_NAMES.map((x) => x.name)).toContain(f);
    for (const f of FIELD_NAMES) expect(f.standing).toBe("proposed");
  });
});
