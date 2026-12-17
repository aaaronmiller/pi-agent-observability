/**
 * Kinds, specific event names and shared field names this component emits (REQ-127, REQ-187).
 * Each carries the standing `proposed` until the Living Documents terminology list holds it
 * (contracts/event-envelope.md, Standing; held H-5). Nothing here is emitted on a real machine
 * before the list accepts it.
 */
import type { Kind } from "./envelope";

export const STANDING = "proposed" as const;

export const KIND_NAMES = (["gate", "steering", "recovery", "delegation", "risk", "discovery", "placement"] as const).map(
  (name) => ({ name, standing: STANDING }),
);

export type EventNameRow = { name: string; kind: Kind; standing: typeof STANDING };
const n = (name: string, kind: Kind): EventNameRow => ({ name, kind, standing: STANDING });

// Measurements are discovery; alerts, gaps, losses, refusals and unknown kinds are risk (research R-10).
export const EVENT_NAMES: EventNameRow[] = [
  n("session.start", "discovery"),
  n("session.end", "discovery"),
  n("heartbeat", "discovery"),
  n("run.outcome", "discovery"),
  n("tool.start", "discovery"),
  n("tool.end", "discovery"),
  n("model.call", "discovery"),
  n("gateway.call", "discovery"),
  n("usage.row", "discovery"),
  n("host.reading", "discovery"),
  n("job.state", "discovery"),
  n("status_header.figures", "discovery"),
  n("coverage.entry", "discovery"),
  n("event.rebuilt", "discovery"),
  n("alert.raised", "risk"),
  n("gap.found", "risk"),
  n("capture.loss", "risk"),
  n("event.refused", "risk"),
  n("event.unknown_kind", "risk"),
  n("recovery.recovered", "recovery"),
  n("recovery.record", "recovery"),
  n("skill.loaded", "discovery"),
  n("skill.outcome", "discovery"),
  n("agent.start", "discovery"),
  n("agent.end", "discovery"),
  n("turn.start", "discovery"),
  n("turn.end", "discovery"),
  n("message.user", "discovery"),
  n("model.change", "discovery"),
  n("model.thinking", "discovery"),
  n("context.compaction", "discovery"),
  n("branch.navigate", "discovery"),
  n("error.raised", "risk"),
  n("custom.event", "discovery"),
  n("recovery.restart", "recovery"),
  // A session that waits on its operator (build list B3): a permission prompt, or a notice that the harness is waiting for input.
  n("permission.request", "gate"),
  n("operator.wait", "gate"),
];

export const ENVELOPE_FIELDS = [
  "envelope_version", "producer_id", "producer_epoch", "seq", "source", "machine_id", "harness", "session_id",
  "project_id", "task_id", "occurred_at", "received_at", "kind", "name", "semconv_version", "payload", "locator", "rebuilt",
] as const;

export const FIELD_NAMES = [
  ...ENVELOPE_FIELDS,
  "session_class", "header_state", "call_sources", "join_state", "delivery_state", "arrival_state", "tool_outcome",
  "refusal_reason", "state", "observed_at", "last_known_value",
].map((name) => ({ name, standing: STANDING }));

/** Version of the OpenTelemetry semantic conventions the standard names below follow (research R-15; standing proposed). */
export const SEMCONV_VERSION = "1.28.0";

/** Standard measurement names, keyed by this component's own field (REQ-165). */
export const STANDARD_MEASUREMENTS: Record<string, string> = {
  input_tokens: "gen_ai.usage.input_tokens",
  output_tokens: "gen_ai.usage.output_tokens",
};

/** The sixteen event types the harnesses emit today, each mapped to one kind and one name (research R-10, REQ-187). */
export const LEGACY_TYPES: Record<string, { kind: Kind; name: string }> = {
  session_start: { kind: "discovery", name: "session.start" }, session_shutdown: { kind: "discovery", name: "session.end" },
  agent_start: { kind: "discovery", name: "agent.start" }, agent_end: { kind: "discovery", name: "agent.end" },
  turn_start: { kind: "discovery", name: "turn.start" }, turn_end: { kind: "discovery", name: "turn.end" },
  user_message: { kind: "discovery", name: "message.user" }, assistant_message: { kind: "discovery", name: "model.call" },
  tool_call: { kind: "discovery", name: "tool.start" }, tool_result: { kind: "discovery", name: "tool.end" },
  model_change: { kind: "discovery", name: "model.change" }, thinking: { kind: "discovery", name: "model.thinking" },
  error: { kind: "risk", name: "error.raised" }, custom: { kind: "discovery", name: "custom.event" },
  compaction: { kind: "discovery", name: "context.compaction" }, branch_nav: { kind: "discovery", name: "branch.navigate" },
};

/**
 * Event types the hook adapters emit beyond the sixteen above (2026-12-16). They are kept apart so the older list stays the
 * record of what every harness sends; these two exist only where the harness has a hook for them (two of the harnesses today; adapters/README.md names them).
 */
export const ADAPTER_TYPES: Record<string, { kind: Kind; name: string }> = {
  permission_request: { kind: "gate", name: "permission.request" },
  operator_wait: { kind: "gate", name: "operator.wait" },
};
