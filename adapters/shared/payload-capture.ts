/**
 * Payload capture is off unless a setting turns it on (REQ-024, REQ-025). With it off, the fields that carry
 * what a person or an agent wrote or read (prompts, replies, tool arguments and results, file paths,
 * summaries) are dropped before an event leaves the process; ids, names, counts, usage and outcomes stay.
 * With it on, content is kept but still goes through redaction.
 */
export const CAPTURE_VARIABLE = "OBS_PAYLOAD_CAPTURE";

export function captureOn(env: Record<string, string | undefined> = process.env): boolean {
  return env[CAPTURE_VARIABLE] === "on";
}

const CONTENT_KEYS = new Set([
  "prompt", "text", "thinking", "content_text", "args", "tool_input", "tool_response", "system_prompt", "system_prompt_options",
  "custom_prompt", "append_system_prompt", "context_files", "skills", "details_summary_text", "summary_preview", "error_message",
  "message", "session_file", "previous_session_file", "data", "last_assistant_message", "input_messages", "stderr", "stdout", "command",
  // A notice's title is free text written by the harness and can carry prompt or file content, like its message (commit review, 2026-12-16).
  "title",
]);

export function stripContent(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let dropped = false;
  for (const [k, v] of Object.entries(payload)) {
    if (CONTENT_KEYS.has(k)) { dropped = true; continue; }
    out[k] = v;
  }
  if (dropped) out.payload_captured = false;
  return out;
}
