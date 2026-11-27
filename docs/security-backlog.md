# Security backlog

Faults found in this component, by file and kind, never by value. The component is a prototype; a fault with a simple fix is fixed on the spot, and the rest waits here for the later security pass. Each entry names the task that fixed it, or stays open with its reason.

| # | Where | Kind | Status |
|---|---|---|---|
| 1 | `apps/observability/server.ts`, `justfile`, `.env.sample`, `README.md`, `apps/observability/public/` | The access token is accepted in an address query, printed in the start address and written to the log at boot | fixed by T084, T088 |
| 2 | `apps/observability/server.ts` | A wider bind than loopback is allowed, a missing token falls back to a generated one, and cross-origin access is open to any origin | fixed by T086 |
| 3 | `apps/observability/server.ts` | The health route answers without access and reports one version for the whole program | fixed by T114 (the route answers part versions and counts only: no token, path or secret; whether it should also need access is left open, because a monitor may ask it) |
| 4 | whole tree | No redaction of key-shaped values before storing or sending | fixed by T082; a later change to `adapters/shared/redact.ts` stopped redacting some token-named keys and was restored with a table-driven regression test |
| 5 | `adapters/shared/obs-client.ts`, `adapters/claude-code.ts`, `adapters/codex.ts`, `adapters/hermes.ts`, `deploy/pi-observability.service` | A fixed development token is the default in tracked files and in the service unit | fixed by T088 |
| 6 | `deploy/link-remote-obs.sh` | A fixed private network address is a default in the script | fixed by T040 |
| 7 | `apps/observability/envelope.test.ts` | A machine nickname appears in a test fixture | fixed by T129 |
| 8 | `docs/SPEC-V2-UI.md`, `docs/V3-PLAN.md`, `docs/V3-STATUS.md`, `.claude/commands/install.md` | The fixed development token and start addresses that carry it appear in tracked documents | fixed by T135, T136 |
| 9 | the published git history | Earlier commits keep the token, a machine nickname and a private network address. Ruled 2026-11-27 (A): this does not block building. Only the operator can rewrite published history, and no task does | open: the operator's choice |
| 10 | `adapters/shared/safe-fs.ts` | A stale lock could be broken by two processes at once, so both believed they held it | fixed (lock claim folder, `tests/lock-race.test.ts`) |
| 11 | `extension/pi-observability.ts` | A boot snapshot copied instruction text, tool lists and file hashes into the event stream | fixed (T108: the snapshot is removed; H-33) |
| 12 | `adapters/shared/redact.ts` | Home paths of other systems and secret-named keys inside objects, errors, maps and sets were not redacted | fixed (regression test `tests/redaction-regression.test.ts`) |
| 13 | `apps/observability/access.ts`, `apps/observability/server.ts` | A client that only reads had to hold the full credential | fixed by T120 (read-only credentials may read and never write; the token list is read from a variable named after the access variable with a read-only suffix) |
| 14 | `apps/observability/server.ts` | The old routes (`/sessions`, `/projects`, `/events`, the event stream) still read and write the old table; they sit behind the access token but are not part of the read interface and do not apply the source list | open: the screen moves onto the read questions (H-34) and the old routes are then removed |
| 15 | `apps/observability/views-server.ts` | The views part passes requests through to the events part without a token of its own and listens on loopback by default; a wider bind there would expose the screen and the pass-through to the network, where the events part still checks the token on every request | open: checked at the later security pass (bind check for this process) |
| 16 | `apps/observability/watchdog/deliver.ts` | Alerts are sent to the intake address from a setting; the address is not checked to be loopback or a known host | open: waits for the real intake (T133) |
