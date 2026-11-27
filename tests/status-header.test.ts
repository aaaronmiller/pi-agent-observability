import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseStatusHeader } from "../adapters/shared/status-header";

const form = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/status-header-form.json"), "utf8"));
const AT = "2026-11-27T10:00:00.000Z";
const ctx = { session_id: "s1", reply_locator: "replies#1", observed_at: AT };
const BODY = "Here is the answer.\n\nSecond paragraph: with a colon.\n";
const full = ["status-header: 1", "context_window_size: 200000", "context_in_use: 52000", "compaction_level: 1", "compaction_count: 2", "tokens_used: 91000", "status_line: working on the fixture"].join("\n");

// the reply store of the fixture: replies are kept whole, in their own record
const replies = new Map<string, string>();
const store = (loc: string, text: string) => { replies.set(loc, text); return loc; };

test("a valid header stores the declared fields; the reply read back through its locator is byte-identical", () => {
  const reply = `${full}\n\n${BODY}`;
  const copy = reply.slice();
  const p = parseStatusHeader(reply, form, { ...ctx, reply_locator: store("replies#1", reply) });
  expect(reply).toBe(copy); // never changed
  expect(replies.get(p.reply_locator)).toBe(reply);
  expect(p).toMatchObject({ session_id: "s1", form_version: "1", header_state: "parsed" });
  expect(p.fields.context_in_use).toMatchObject({ value: 52000, state: "observed", source: "status-header", observed_at: AT });
  expect(p.fields.status_line.value).toBe("working on the fixture");
  expect(Object.keys(p.fields).sort()).toEqual(Object.keys(form.fields).sort());
});

test("a reply with no header is absent and every header field is unavailable", () => {
  const p = parseStatusHeader(BODY, form, ctx);
  expect(p.header_state).toBe("absent");
  for (const r of Object.values(p.fields)) expect(r).toMatchObject({ state: "unavailable", value: null });
});

test("a broken header is malformed: a non-number where a number is due, a line with no colon, an unknown form version", () => {
  expect(parseStatusHeader(full.replace("context_in_use: 52000", "context_in_use: lots") + "\n\n" + BODY, form, ctx).header_state).toBe("malformed");
  expect(parseStatusHeader(full.replace("tokens_used: 91000", "tokens_used 91000") + "\n\n" + BODY, form, ctx).header_state).toBe("malformed");
  expect(parseStatusHeader(full.replace("status-header: 1", "status-header: 7") + "\n\n" + BODY, form, ctx).header_state).toBe("malformed");
  const bad = parseStatusHeader(full.replace("context_in_use: 52000", "context_in_use: lots") + "\n\n" + BODY, form, ctx);
  expect(bad.fields.context_in_use).toMatchObject({ state: "unavailable", value: null, reason: "malformed" });
});

test("a header lacking one figure is incomplete, with that figure unavailable and the others read", () => {
  const p = parseStatusHeader(full.replace("compaction_count: 2\n", "") + "\n\n" + BODY, form, ctx);
  expect(p.header_state).toBe("incomplete");
  expect(p.fields.compaction_count).toMatchObject({ state: "unavailable", value: null });
  expect(p.fields.tokens_used.value).toBe(91000);
});

test("a header not at the start of the reply is not read: a quoted example in the body does not count", () => {
  expect(parseStatusHeader(`${BODY}\n${full}\n`, form, ctx).header_state).toBe("absent");
});
