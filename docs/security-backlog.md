# Security backlog

Faults found in this component, by file and kind, never by value. The component is a prototype; a fault with a simple fix is fixed on the spot, and the rest waits here for the later security pass. Each entry names the task that fixes it.

| # | Where | Kind | Fixed by |
|---|---|---|---|
| 1 | `apps/observability/server.ts`, `justfile`, `.env.sample`, `README.md`, `apps/observability/public/` | The access token is accepted in an address query, printed in the start address and written to the log at boot | T084, T088 |
| 2 | `apps/observability/server.ts` | A wider bind than loopback is allowed, a missing token falls back to a generated one, and cross-origin access is open to any origin | T086 |
| 3 | `apps/observability/server.ts` | The health route answers without access and reports one version for the whole program | T114 |
| 4 | whole tree | No redaction of key-shaped values before storing or sending | T082 |
| 5 | `adapters/shared/obs-client.ts`, `adapters/claude-code.ts`, `adapters/codex.ts`, `adapters/hermes.ts`, `deploy/pi-observability.service` | A fixed development token is the default in tracked files and in the service unit | T088 |
| 6 | `deploy/link-remote-obs.sh` | A fixed private network address is a default in the script | T040 |
| 7 | `apps/observability/envelope.test.ts` | A machine nickname appears in a test fixture | T129 |
| 8 | `docs/SPEC-V2-UI.md`, `docs/V3-PLAN.md`, `docs/V3-STATUS.md`, `.claude/commands/install.md` | The fixed development token and start addresses that carry it appear in tracked documents | T135, T136 |
| 9 | the published git history | Earlier commits keep the token, a machine nickname and a private network address. Ruled 2026-11-27 (A): this does not block building. Only the operator can rewrite published history, and no task does | none (operator's choice) |
