# Test fixtures

Rules for everything under `tests/`:

- Made-up names only. No real session, no live store, no real machine.
- Machine identities are the placeholders `machine-a` and `machine-b`.
- Allowed made-up names: `user` and `u` (already used in `adapters/import-pi-sessions.ts` and `scripts/projects-scan.test.ts`), `project-a`, `project-b`, `agent-a`, `agent-b`, `session-1`, `session-2`, `producer-a`, `producer-b`, `harness-a` to `harness-e`.
- No home-directory path, user name, host name, network address other than the loopback address, or email address.
- `secrets.json` holds the fixture access token and one made-up key in each of three shapes: a prefixed key string, a bearer authorization header value and a `NAME=value` environment line. The shapes are a proposal held as H-22 in `specs/001-events-from-record/tasks.md`. A ruling for other shapes changes this fixture only.
- Tests that need a key shape that real tools use build it at run time from pieces, so no tracked file holds a string that a credential scan would flag.
