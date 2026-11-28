/**
 * The event envelope (contracts/event-envelope.md, data-model.md Event) and its validator.
 * Every field is treated as hostile: types, sizes and unknown fields are checked, and anything
 * malformed is refused with a reason that names the source.
 */

export const ENVELOPE_VERSION = "1";
export const KINDS = ["gate", "steering", "recovery", "delegation", "risk", "discovery", "placement"] as const;
export type Kind = (typeof KINDS)[number];
export const STATES = ["observed", "estimated", "stale", "unavailable", "conflicting"] as const;
export const REFUSAL_REASONS = ["unknown_version", "invalid_version", "invalid_event", "reused_sequence"] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

export const MAX_PAYLOAD_BYTES = 65536;
export const MAX_FIELD_LENGTH = 256;
export const MAX_BATCH = 500;
const MAX_DEPTH = 8;

export type EnvelopeEvent = {
  envelope_version: string;
  producer_id: string;
  producer_epoch: number;
  seq: number;
  source: string;
  machine_id: string;
  harness?: string;
  session_id?: string;
  project_id?: string;
  task_id?: string;
  occurred_at: string;
  received_at?: string;
  kind: string;
  name: string;
  semconv_version?: string;
  payload: Record<string, unknown>;
  locator?: string;
  rebuilt: boolean;
};

export type Validation =
  | { ok: true; event: EnvelopeEvent; unknownKind: boolean }
  | { ok: false; refusal_reason: RefusalReason; source: string; envelope_version: string | null; detail: string };

export const ENVELOPE_FIELDS = [
  "envelope_version", "producer_id", "producer_epoch", "seq", "source", "machine_id", "harness", "session_id",
  "project_id", "task_id", "occurred_at", "kind", "name", "semconv_version", "payload", "locator", "rebuilt",
] as const;
const ALLOWED = new Set<string>(ENVELOPE_FIELDS);
export const ENVELOPE_REQUIRED = ["envelope_version", "producer_id", "producer_epoch", "seq", "source", "machine_id", "occurred_at", "kind", "name", "payload"] as const;
const REQUIRED_TEXT = ["producer_id", "source", "machine_id", "kind", "name"] as const;
const OPTIONAL_TEXT = ["harness", "session_id", "project_id", "task_id", "semconv_version", "locator"] as const;

// printable text without control characters, bounded
const plain = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_FIELD_LENGTH && !/[\u0000-\u001f\u007f]/.test(v);

/** A time as RFC 3339 writes it: date, `T`, time, optional fraction, and a `Z` or a numeric offset. Nothing else is a time. */
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
export function isRfc3339(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 64) return false;
  const m = RFC3339.exec(v);
  if (!m) return false;
  const [y, mo, d, h, mi, se] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || se > 59) return false;
  if (m[7] !== undefined && (Number(m[8]) > 23 || Number(m[9]) > 59)) return false;
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return false;
  return !Number.isNaN(Date.parse(v));
}

function depthOk(v: unknown, d = 0): boolean {
  if (d > MAX_DEPTH) return false;
  if (Array.isArray(v)) return v.length <= 1000 && v.every((x) => depthOk(x, d + 1));
  if (v !== null && typeof v === "object") {
    const ks = Object.keys(v as object);
    return ks.length <= 200 && ks.every((k) => k !== "__proto__" && depthOk((v as Record<string, unknown>)[k], d + 1));
  }
  return true;
}

const VERSION_FORM = /^[0-9]{1,4}(\.[0-9]{1,4}){0,2}$/;

export function validateEvent(input: unknown): Validation {
  const bad = (reason: RefusalReason, source: string, version: string | null, detail: string): Validation =>
    ({ ok: false, refusal_reason: reason, source, envelope_version: version, detail });
  if (input === null || typeof input !== "object" || Array.isArray(input)) return bad("invalid_event", "unknown", null, "not an object");
  const e = input as Record<string, unknown>;
  const source = plain(e.source) ? e.source : "unknown";
  // A version is digits and dots only (1, 1.2, 1.2.3): anything else could carry a secret into the refusal record, so it is never kept.
  const ver = typeof e.envelope_version === "string" && VERSION_FORM.test(e.envelope_version) ? e.envelope_version : null;
  if (ver === null) return bad("invalid_version", source, null, "envelope_version missing or malformed");
  if (e.envelope_version !== ENVELOPE_VERSION) return bad("unknown_version", source, ver, "envelope_version not supported");
  for (const k of Object.keys(e)) if (!ALLOWED.has(k)) return bad("invalid_event", source, ver, "an unknown field is present"); // the name is not echoed: it may hold a secret
  for (const k of REQUIRED_TEXT) if (!plain(e[k])) return bad("invalid_event", source, ver, `${k} missing or malformed`);
  for (const k of OPTIONAL_TEXT) if (e[k] !== undefined && !plain(e[k])) return bad("invalid_event", source, ver, `${k} malformed`);
  if (!Number.isSafeInteger(e.producer_epoch) || (e.producer_epoch as number) < 0) return bad("invalid_event", source, ver, "producer_epoch must be a non-negative integer");
  if (!Number.isSafeInteger(e.seq) || (e.seq as number) < 0) return bad("invalid_event", source, ver, "seq must be a non-negative integer");
  if (!isRfc3339(e.occurred_at)) return bad("invalid_event", source, ver, "occurred_at must be an RFC 3339 time with an offset");
  if (e.payload === null || typeof e.payload !== "object" || Array.isArray(e.payload)) return bad("invalid_event", source, ver, "payload must be an object");
  if (!depthOk(e.payload)) return bad("invalid_event", source, ver, "payload too deep or too wide");
  if (new TextEncoder().encode(JSON.stringify(e.payload)).length > MAX_PAYLOAD_BYTES) return bad("invalid_event", source, ver, "payload too large");
  if (e.rebuilt !== undefined && typeof e.rebuilt !== "boolean") return bad("invalid_event", source, ver, "rebuilt must be true or false");
  const event: EnvelopeEvent = { ...(e as unknown as EnvelopeEvent), rebuilt: e.rebuilt === true };
  return { ok: true, event, unknownKind: !(KINDS as readonly string[]).includes(event.kind) };
}
