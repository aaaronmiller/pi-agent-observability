# Interface differences

The events contract (specs/001-events-from-record/contracts and data-model.md) is the authority. This page lists where a consumer departs from it. Each row is pinned by a test in tests/consumer-contracts.test.ts, which runs the consumers' own adapter sources (copied verbatim, tests/fixtures/consumers/SOURCE.md) against this component's real answers. This component does not edit the other components.

Fixed here (this component departed from its own contract): call rows lacked `tokens`, `attempt_id`, `session_id`, `task_id` and the other fields of the Call row. The calls answer now returns the joined call rows.

| ID | Consumer | Consumer reads | Contract says | Held row |
|---|---|---|---|---|
| D-1 | views, readers/tool-calls.ts | payload `call` and `tool` | Tool call: `tool_call_id`, `tool_name` (data-model.md) | H-36 |
| D-2 | views, readers/events-adapter.ts | gap `from`, `to` | Gap: `missing_from`, `missing_to` (data-model.md) | H-37 |
| D-3 | views, readers/events-adapter.ts and agent-figures.ts | questions `events`, `after`, `gaps`; event name `agent.figures` | Read interface offers neither; the event is `status_header.figures` (vocabulary) | H-29, H-30, H-38 |

D-3 detail: the three questions are already held (H-29 catch-up, H-30 gaps). The name `agent.figures` has no producer here; the contract's event is `status_header.figures`, and the figures answer reads that.

| ID | Consumer | Consumer reads | Contract says | Held row |
|---|---|---|---|---|
| D-4 | views, readers/events-adapter.ts (HELD_QUESTIONS) | questions `proposals`, `reviews`, `settings` | Read interface offers none of them (the offered list is the contract's) | H-40 |
| D-5 | views | question `workflows` and its rows | No such question or event name in the contract or vocabulary | H-41 |
| D-6 | views and the other consumers | the access token as a query value, a cookie from a stored login, and a token on a command line | The token is read from the Authorization header or the login cookie only; an address carrying `token` is refused with 400; the cookie expires and logout ends it; `--obs-token` is visible in the process list and the extension warns | H-42 |

D-4 and D-5 detail: the consumer lists these names as held questions; this component answers `unknown question` (404) for each, never an empty list. D-6 detail: the token cases are pinned by tests/no-token-in-address.test.ts, tests/lower-findings.test.ts and tests/bind.test.ts.
