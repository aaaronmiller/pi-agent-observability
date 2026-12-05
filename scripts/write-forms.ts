#!/usr/bin/env bun
/**
 * Writes the two published forms from the code that defines them (REQ-165, REQ-082):
 * forms/event-envelope.json from shared/envelope.ts and forms/read-interface.json from the read interface.
 * `--check` writes nothing and exits 1 when a form in the tree differs from what would be written.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENVELOPE_FIELDS, ENVELOPE_REQUIRED, ENVELOPE_VERSION, KINDS, MAX_FIELD_LENGTH, MAX_PAYLOAD_BYTES, STATES } from "../shared/envelope.ts";
import { READ_INTERFACE_VERSION, READ_QUESTIONS } from "../apps/observability/read-interface/service.ts";

const text = { type: "string", minLength: 1, maxLength: MAX_FIELD_LENGTH };
const PROPS: Record<string, unknown> = {
  envelope_version: { type: "string", enum: [ENVELOPE_VERSION] },
  producer_id: text, producer_epoch: { type: "integer", minimum: 0 }, seq: { type: "integer", minimum: 0 },
  source: text, machine_id: text, harness: text, session_id: text, project_id: text, task_id: text,
  occurred_at: { type: "string", format: "date-time" },
  kind: { ...text, description: `one of ${KINDS.join(", ")}; any other kind is stored, flagged and counted` },
  name: text, semconv_version: text, locator: text,
  payload: { type: "object", description: `at most ${MAX_PAYLOAD_BYTES} bytes` },
  rebuilt: { type: "boolean" },
};

export function envelopeForm() {
  return {
    version: ENVELOPE_VERSION,
    title: "Event envelope",
    schema: {
      type: "object", required: [...ENVELOPE_REQUIRED], additionalProperties: false,
      properties: Object.fromEntries(ENVELOPE_FIELDS.map((f) => [f, PROPS[f]])),
    },
  };
}

const READING = {
  type: "object", required: ["subject", "measure", "value", "state", "source", "observed_at"],
  properties: {
    subject: { type: "string" }, measure: { type: "string" }, value: { type: ["string", "number", "boolean", "object", "null"] },
    state: { type: "string", enum: [...STATES] }, source: { type: "string" }, observed_at: { type: "string" },
    last_known_value: {}, last_known_at: { type: "string" }, reason: { type: "string" }, basis: { type: "string", enum: ["declared", "measured"] },
    age_seconds: { type: "number" },
  },
};

export function readInterfaceForm() {
  return {
    version: READ_INTERFACE_VERSION,
    title: "Read interface",
    request: "GET /read/<question>, with the access token in the Authorization header (never in the address)",
    questions: READ_QUESTIONS.map((name) => ({ name })),
    parameters: {
      events: {
        producer_id: "text, optional", session: "text, optional", kind: "text, optional", limit: "positive integer, optional",
        order: "oldest (the default, as if absent) or newest; newest answers the newest `limit` events (all when no limit) in chronological order and adds `truncated` and `older_events`",
      },
    },
    answer_schema: {
      type: "object", required: ["interface_version", "question", "answered_at"],
      properties: {
        interface_version: { type: "string", enum: [READ_INTERFACE_VERSION] }, question: { type: "string", enum: [...READ_QUESTIONS] },
        answered_at: { type: "string" }, state: { type: "string", enum: ["unavailable"] }, reason: { type: "string" },
        readings: { type: "array", items: READING },
        truncated: { type: "boolean" }, older_events: { type: "integer" },
      },
    },
  };
}

if (import.meta.main) {
  const dir = join(import.meta.dir, "..", "forms");
  const files: [string, string][] = [
    ["event-envelope.json", JSON.stringify(envelopeForm(), null, 2) + "\n"],
    ["read-interface.json", JSON.stringify(readInterfaceForm(), null, 2) + "\n"],
  ];
  if (process.argv.includes("--check")) {
    const off = files.filter(([n, body]) => !existsSync(join(dir, n)) || readFileSync(join(dir, n), "utf8") !== body).map(([n]) => n);
    if (off.length) { console.error(`forms out of date: ${off.join(", ")}`); process.exit(1); }
  } else {
    mkdirSync(dir, { recursive: true });
    for (const [n, body] of files) writeFileSync(join(dir, n), body);
  }
}
