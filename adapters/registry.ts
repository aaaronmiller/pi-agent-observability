/**
 * The list of adapters. The store, its readers and the shared code know no harness by name: what
 * differs per harness lives here (REQ-002). A new harness adds one registration.
 */
export type AdapterSession = { sid: string; pool: string; agentName: string; sessionFile?: string };

export type Adapter = {
  id: string;
  matches: (s: AdapterSession) => boolean;
  resumeCommands: (s: AdapterSession) => string[];
};

const adapters: Adapter[] = [];
export function registerAdapter(a: Adapter): void {
  const i = adapters.findIndex((x) => x.id === a.id);
  if (i >= 0) adapters[i] = a; else adapters.push(a);
}
export const registeredAdapters = (): readonly Adapter[] => adapters;

registerAdapter({
  id: "pi",
  matches: (s) => s.pool.includes("pi") || s.agentName === "pi" || s.pool === "default" || s.pool === "manual-agent",
  resumeCommands: (s) => s.sessionFile ? [`pi --fork "${s.sessionFile}"`, `pi --session "${s.sessionFile}"`] : [`pi --fork ${s.sid}`],
});
registerAdapter({ id: "claude-code", matches: (s) => s.pool.includes("claude-code") || s.agentName.includes("claude"), resumeCommands: (s) => [`claude --resume ${s.sid}`] });
registerAdapter({ id: "codex-cli", matches: (s) => s.pool.includes("codex"), resumeCommands: (s) => [`codex --continue ${s.sid}`] });
registerAdapter({ id: "hermes", matches: (s) => s.pool.includes("hermes"), resumeCommands: (s) => [`hermes chat --session ${s.sid}`] });

export function resumeCommandsFor(s: AdapterSession): string[] {
  const out = adapters.filter((a) => a.matches(s)).flatMap((a) => a.resumeCommands(s));
  return out.length ? out : [`# No specific resume command for pool="${s.pool}" agent="${s.agentName}"`, `# Session ID: ${s.sid}`];
}
