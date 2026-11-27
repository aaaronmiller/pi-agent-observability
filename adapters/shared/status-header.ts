/**
 * Parses the reply status header against a form it is given (contracts/status-header.md; the published form is held, H-3).
 * The reply is only read, never changed. A figure that is missing or broken is `unavailable` with the reason, never guessed.
 */
import { makeReading, type Reading } from "../../shared/reading.ts";

export type HeaderForm = { form_version: string; marker: string; fields: Record<string, "number" | "text"> };
export type HeaderState = "parsed" | "absent" | "malformed" | "incomplete";
export type HeaderParse = {
  session_id: string; reply_locator: string; form_version: string; header_state: HeaderState; fields: Record<string, Reading>;
};
export type HeaderContext = { session_id: string; reply_locator: string; observed_at: string };

const SOURCE = "status-header";

export function parseStatusHeader(reply: string, form: HeaderForm, ctx: HeaderContext): HeaderParse {
  const unavailable = (name: string, reason: string): Reading =>
    makeReading({ subject: ctx.session_id, measure: name, value: null, state: "unavailable", source: SOURCE, observed_at: ctx.observed_at, reason });
  const base = { session_id: ctx.session_id, reply_locator: ctx.reply_locator, form_version: form.form_version };
  const all = (reason: string) => Object.fromEntries(Object.keys(form.fields).map((n) => [n, unavailable(n, reason)]));

  // The header is the first block of the reply: lines up to the first blank line.
  const block = reply.replace(/^﻿/, "").split(/\r?\n\r?\n/, 1)[0].split(/\r?\n/);
  const first = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(block[0] ?? "");
  if (!first || first[1] !== form.marker) return { ...base, header_state: "absent", fields: all("absent") };
  if (first[2].trim() !== form.form_version) return { ...base, header_state: "malformed", fields: all("malformed") };

  const fields: Record<string, Reading> = {};
  let malformed = false;
  for (const line of block.slice(1)) {
    const m = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    const type = m ? form.fields[m[1]] : undefined;
    if (!m || !type || m[1] in fields) { malformed = true; continue; }
    const text = m[2].trim();
    if (type === "number") {
      const n = Number(text);
      if (text === "" || !Number.isFinite(n)) { malformed = true; fields[m[1]] = unavailable(m[1], "malformed"); continue; }
      fields[m[1]] = makeReading({ subject: ctx.session_id, measure: m[1], value: n, state: "observed", source: SOURCE, observed_at: ctx.observed_at });
    } else {
      fields[m[1]] = text ? makeReading({ subject: ctx.session_id, measure: m[1], value: text, state: "observed", source: SOURCE, observed_at: ctx.observed_at }) : unavailable(m[1], "malformed");
      if (!text) malformed = true;
    }
  }
  let missing = false;
  for (const n of Object.keys(form.fields)) if (!(n in fields)) { fields[n] = unavailable(n, "missing from the header"); missing = true; }
  return { ...base, header_state: malformed ? "malformed" : missing ? "incomplete" : "parsed", fields };
}
