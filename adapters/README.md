# Pi Observability — Multi-Agent Adapters

Extend the Pi Observability stack to work with **any coding agent** — not just Pi.

All events from all agents land in the same SQLite database, so the **swimlane** and **race** views in the observability dashboard can compare them side-by-side.

## Supported Agents

| Agent | Mechanism | Events captured | Status |
|-------|-----------|-----------------|--------|
| **Pi** | Global extension (`<home>/.pi/agent/extensions/`) | Full lifecycle (16 event types) | ✅ Built-in |
| **oh-my-pi** | Shares Pi's extension system | Full lifecycle | ✅ Auto (via Pi) |
| **Claude Code** | `<home>/.claude/settings.json` hooks | Session, prompt, tool, compact, stop | ✅ adapter |
| **Codex CLI** | `notify` hook in `<home>/.codex/config.toml` | Turn, usage, tool calls | ✅ adapter |
| **Hermes Agent** | Shell hooks in `<home>/.hermes/config.yaml` | Session, LLM, API, tool, subagent | ✅ adapter |

## Quick Install

```bash
# Interactive — prompts for each detected agent
bash adapters/install.sh

# Install for all detected agents (non-interactive)
bash adapters/install.sh --all

# Individual agents
bash adapters/install.sh --claude-code
bash adapters/install.sh --codex
bash adapters/install.sh --hermes

# Dry run (see what would happen)
bash adapters/install.sh --all --dry-run
```

## Architecture

```
┌─────────────┐   hook JSON    ┌──────────────────┐  POST /events  ┌──────────────┐
│ Claude Code │ ──────────────→│                  │ ──────────────→│              │
├─────────────┤   on stdin     │  adapters/       │                │  Pi Obs      │
│ Codex CLI   │ ──────────────→│  claude-code.ts  │                │  Server      │
├─────────────┤                │  codex.ts        │                │  :43190      │
│ Hermes      │ ──────────────→│  hermes.ts       │                │              │
├─────────────┤                │                  │                │  SQLite      │
│ Pi / omp    │ ──extension───→│  (extension/     │                │              │
└─────────────┘   lifecycle    │   pi-observability.ts)            └──────────────┘
                               └──────────────────┘
```

Each adapter script:
1. Reads the hook payload: Claude Code and Hermes send it on **stdin**; Codex passes it as the **last argument**
2. Normalizes to the canonical **ObsEventEnvelope** format
3. Builds the event envelope (`adapters/shared/envelope-form.ts`), puts it in the local capture buffer, and returns. A Claude Code hook never sends anything itself: it starts `adapters/drain.ts` detached (unless one is running or cooling down), and that background drainer POSTs the buffer to `http://127.0.0.1:43190/events` with the token in a request header

The server treats all events the same regardless of source — pool and agent_name distinguish them.

## Manual Setup

### Claude Code

Add to `<home>/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [{
      "matcher": "",
      "hooks": [{
        "type": "command",
        "command": "bun run /path/to/adapters/claude-code.ts",
        "timeout": 5
      }]
    }],
    "UserPromptSubmit": [{ "matcher": "", "hooks": [{ "type": "command", "command": "bun run /path/to/adapters/claude-code.ts", "timeout": 5 }] }],
    "PreToolUse": [{ "matcher": "", "hooks": [{ "type": "command", "command": "bun run /path/to/adapters/claude-code.ts", "timeout": 5 }] }],
    "PostToolUse": [{ "matcher": "", "hooks": [{ "type": "command", "command": "bun run /path/to/adapters/claude-code.ts", "timeout": 5 }] }],
    "PermissionRequest": [{ "matcher": "", "hooks": [{ "type": "command", "command": "bun run /path/to/adapters/claude-code.ts", "timeout": 5 }] }],
    "Notification": [{ "matcher": "", "hooks": [{ "type": "command", "command": "bun run /path/to/adapters/claude-code.ts", "timeout": 5 }] }],
    "SessionEnd": [{ "matcher": "", "hooks": [{ "type": "command", "command": "bun run /path/to/adapters/claude-code.ts", "timeout": 5 }] }],
    "PreCompact": [{ "matcher": "", "hooks": [{ "type": "command", "command": "bun run /path/to/adapters/claude-code.ts", "timeout": 5 }] }],
    "Stop": [{ "matcher": "", "hooks": [{ "type": "command", "command": "bun run /path/to/adapters/claude-code.ts", "timeout": 5 }] }]
  }
}
```

`PermissionRequest` and `Notification` are how a session that waits on its operator reaches the store (build list B3). A permission prompt is stored as `permission.request` and a notice that the session waits (`permission_prompt`, `idle_prompt`, `elicitation_dialog`) as `operator.wait`, both of kind `gate`, with `wait_kind` (`permission`, `idle` or `input`) and, for a prompt, `tool_name`, `permission_mode` and the number of suggestions. Any other notice is a plain `custom.event`. The wait is over at the next event of the same session. A review page lists the waits with `GET /read/events?kind=gate&order=newest&limit=50` and a read token. The hook prints nothing, so the prompt itself is shown as usual.

### Codex CLI

Add to `<home>/.codex/config.toml`:

```toml
notify = ["bun", "run", "/path/to/adapters/codex.ts"]
```

Codex sends only the turn's prompt and final reply, so the adapter reads the served model, every tool call with its output, and the turn's token usage from the session rollout under `<home>/.codex/sessions` (or `$CODEX_HOME/sessions`). Each run is a separate process and gives up sending after four seconds, so an unreachable server never holds Codex up. `OBS_TAGS` and `DSCTL_RUN_ID` add tags, as for Claude Code.

### Hermes Agent

Add to `<home>/.hermes/config.yaml`:

```yaml
hooks:
  on_session_start:
    - command: "bun run /path/to/adapters/hermes.ts"
      timeout: 5
  on_session_end:
    - command: "bun run /path/to/adapters/hermes.ts"
      timeout: 5
  pre_tool_call:
    - command: "bun run /path/to/adapters/hermes.ts"
      timeout: 5
  post_api_request:
    - command: "bun run /path/to/adapters/hermes.ts"
      timeout: 5
  subagent_stop:
    - command: "bun run /path/to/adapters/hermes.ts"
      timeout: 5
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OBS_SERVER_URL` | `http://127.0.0.1:43190` | Observability server URL |
| `OBS_AUTH_TOKEN` | none (required) | Auth token matching the server; never put in an address |
| `OBS_POOL` | `claude-code` / `codex-cli` / `hermes` | Pool name for event grouping |
| `OBS_NAME` | agent name | Friendly agent name in the UI |

## File Structure

```
adapters/
├── README.md              # This file
├── install.sh             # One-command installer for all agents
├── shared/
│   └── obs-client.ts      # Core ObsEvent construction + HTTP POST
├── claude-code.ts         # Claude Code hook handler
├── codex.ts               # Codex CLI notify handler
└── hermes.ts              # Hermes Agent hook handler
```

## Envelope, local buffer and content

- Every event is sent in the version "1" envelope of the events part with one of seven kinds (`gate`, `steering`, `recovery`, `delegation`, `risk`, `discovery`, `placement`); the sixteen harness event types each map to one kind and name (`shared/vocabulary.ts`).
- Events wait in an owner-only local capture buffer (folders 0700, files 0600, links refused) until the events part has taken them, so a stopped part loses nothing and a full buffer records a loss instead of blocking the agent.
- Only events the store's receipt says it took leave the buffer (`judgeAnswer` in `shared/obs-client.ts`). A store that answers 200 and refuses the batch (the older intake answers `{"ingested":0,"rejected":[...]}`) leaves the whole backlog in place; the drainer gives up after three such answers and hooks leave it alone for `OBS_DRAIN_COOLDOWN_MS` (60 s). A receipt must account for every event of the batch (accepted + ignored + refused make the batch, each refusal naming a different event of it); one that does not, such as `{"accepted":1,"ignored":0,"refused":[]}` for 50 events, takes nothing and the batch is sent again. The Pi extension judges the answer the same way.
- Drainer settings: `OBS_DRAIN_LINGER_MS` (15 s watched after the buffer empties), `OBS_DRAIN_MAX_MS` (10 min per drainer), `OBS_DRAIN_REQUEST_MS` (30 s per batch), `OBS_DRAIN_COOLDOWN_MS`. `OBS_HOOK_SEND_DEADLINE_MS` set above zero puts the old in-hook send back, with that deadline, for a store on this machine. The store behind a tunnel answers a cold connection in 70 to 150 ms, so the old 30 ms in-hook deadline never delivered through it (2026-12-10).
- No prompt, reply, tool argument, tool result or file path is sent unless `OBS_PAYLOAD_CAPTURE=on`; with it on, key-shaped values and home folder names are still removed first. Events carry a locator (`harness:session#position`) that points at the harness's own log instead of a copy.
- The token is read from the environment and travels only in a request header, never in an address.
- `import-pi-sessions.ts` rebuilds sessions from the harness logs as pointers, with gaps recorded, through the same envelope.
