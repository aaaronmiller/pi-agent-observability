/**
 * Turns the events the adapters build (legacy type names) into the versioned envelope of
 * contracts/event-envelope.md, with names from shared/vocabulary.ts. One place, so every adapter
 * and the pi extension send one form (REQ-001, REQ-003).
 */
import { ENVELOPE_VERSION } from "../../shared/envelope.ts";
import { SEMCONV_VERSION, STANDARD_MEASUREMENTS } from "../../shared/vocabulary.ts";
import { captureOn, stripContent } from "./payload-capture.ts";
import { redactValue } from "./redact.ts";
import { defaultProjectIdentity } from "./project-identity.ts";

export type SessionClass = "headless" | "operator" | "unavailable";

/** The class the harness input states; never a guess. OBS_SESSION_CLASS lets an operator declare it. */
export function sessionClassOf(input: Record<string, unknown> | undefined, env: Record<string, string | undefined> = process.env): SessionClass {
  const e = env.OBS_SESSION_CLASS;
  if (e === "headless" || e === "operator") return e;
  const h = input?.headless;
  if (h === true) return "headless";
  if (h === false) return "operator";
  return "unavailable";
}

const NAME: Record<string, string> = {
  session_start: "session.start", session_shutdown: "session.end",
  tool_call: "tool.start", tool_result: "tool.end", assistant_message: "model.call",
  agent_start: "agent.start", agent_end: "agent.end", turn_start: "turn.start", turn_end: "turn.end",
  user_message: "message.user", model_change: "model.change", compaction: "context.compaction", branch_nav: "branch.navigate",
};
export const eventNameOf = (type: string): string => NAME[type] ?? type.replace(/_/g, ".");

export type LegacyEvent = {
  type: string; ts: string; session_id: string; cwd?: string; pool?: string; payload: any; seq: number;
  producer_id?: string; producer_epoch?: number; machine_id?: string; session_class?: SessionClass;
  provider?: string; model?: string;
};

export function toEnvelopeForm(e: LegacyEvent, harness: string): Record<string, unknown> {
  const name = eventNameOf(e.type);
  let payload: Record<string, unknown> = e.payload && typeof e.payload === "object" ? { ...e.payload } : { value: e.payload };
  if (e.type === "session_start") payload.session_class = e.session_class ?? "unavailable";
  if (e.type === "tool_result") payload.tool_outcome = payload.is_error === true ? "failed" : payload.is_error === false ? "succeeded" : "unknown";
  if (e.type === "tool_result" && payload.tool_outcome === "failed" && typeof payload.failure_type !== "string") payload.failure_type = "error";
  if (e.type === "session_shutdown" && payload.outcome === undefined && typeof payload.reason === "string") payload.outcome = payload.reason === "quit" ? "ended" : payload.reason;
  if (e.provider) payload.provider ??= e.provider;
  if (e.model) payload.model ??= e.model;
  // standard measurements carry the open standard's name and the version of its conventions (R-15)
  const usage = payload.usage as Record<string, unknown> | undefined;
  const measurements: Record<string, number> = {};
  if (usage && typeof usage === "object") {
    const given: Record<string, unknown> = { input_tokens: usage.input, output_tokens: usage.output };
    for (const [field, std] of Object.entries(STANDARD_MEASUREMENTS)) if (typeof given[field] === "number") measurements[std] = given[field] as number;
  }
  const standard = Object.keys(measurements).length > 0;
  if (standard) payload.measurements = measurements;
  // Folder paths never go into the shared store: the folder becomes a placeholder project identity and the path stays in local state.
  for (const k of ["cwd", "session_file", "previous_session_file", "folder_path"]) delete payload[k];
  let project_id: string | undefined;
  if (typeof e.cwd === "string" && e.cwd && e.session_id) {
    try { project_id = defaultProjectIdentity().identify(e.session_id, e.cwd); } catch { project_id = undefined; }
  }
  return {
    // The session's own record holds the text; the store holds only this pointer (REQ-006). Position 1 is the first record of the log.
    locator: `${harness}:${e.session_id}#${e.seq}`,
    ...(project_id ? { project_id } : {}),
    ...(standard ? { semconv_version: SEMCONV_VERSION } : {}),
    envelope_version: ENVELOPE_VERSION,
    producer_id: e.producer_id ?? harness,
    producer_epoch: e.producer_epoch ?? 0,
    seq: e.seq,
    source: harness,
    machine_id: e.machine_id ?? "unavailable",
    harness,
    session_id: e.session_id,
    occurred_at: e.ts,
    kind: "discovery",
    name,
    payload: redactValue(captureOn() ? payload : stripContent(payload)) as Record<string, unknown>,
  };
}
