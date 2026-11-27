import type { Envelope } from "./events-stream";

export interface ToolCall { call: string; tool: string; state: "running" | "done" | "failed" | "unknown"; startedAt: number; endedAt: number | null }

export function toolCalls(events: Envelope[], session: string): ToolCall[] {
  const calls = new Map<string, ToolCall>();
  for (const e of events.filter((x) => x.session === session).sort((a, b) => a.time - b.time)) {
    const id = String(e.payload?.call ?? "");
    if (e.name === "tool.start") calls.set(id, { call: id, tool: String(e.payload?.tool ?? ""), state: "running", startedAt: e.time, endedAt: null });
    if (e.name === "tool.end" && calls.has(id)) {
      const c = calls.get(id)!;
      const o = e.payload?.tool_outcome;
      c.state = o === "succeeded" ? "done" : o === "failed" ? "failed" : "unknown";
      c.endedAt = e.time;
    }
  }
  return [...calls.values()].sort((a, b) => a.startedAt - b.startedAt);
}
