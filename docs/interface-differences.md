# Interface differences

The events contract (specs/001-events-from-record/contracts and data-model.md) is the authority. This page lists where a consumer departs from it. Each row is pinned by a test in tests/consumer-contracts.test.ts, which runs the consumers' own adapter sources (copied verbatim, tests/fixtures/consumers/SOURCE.md) against this component's real answers. This component does not edit the other components.

Added here (2026-12-04, later): `events` takes `order=newest` (with `limit`): the newest N events in chronological order, with `truncated` and `older_events` in the answer, cut by a store query (`latestEvents`). Without it the answer is unchanged. The views ask for it so a large store reads as its newest window; a read interface older than this clause ignores the parameter and answers no `truncated`, which the views read as too old, not as a window. Pinned by `tests/read-events-newest.test.ts` and the `views_form.newest` entries of the shared fixture.

Fixed here (this component departed from its own contract): call rows lacked `tokens`, `attempt_id`, `session_id`, `task_id` and the other fields of the Call row. The calls answer now returns the joined call rows.

Added here (Wave 1 Edge 3, H-29 and H-30, closed 2026-12-04; shared fixture `tests/fixtures/read-interface/events-after-gaps.json`, checked by `tests/read-fixture-shared.test.ts`): the read interface now offers `events`, `after`, and `gaps`, and `gaps` exposes `from` and `to` alongside `missing_from` and `missing_to` (resolving D-2 and the questions part of D-3 on the events side).

| ID | Consumer | Consumer reads | Contract says | Held row |
|---|---|---|---|---|
| D-1 | views, readers/tool-calls.ts | payload `call` and `tool` | Tool call: `tool_call_id`, `tool_name` (data-model.md) | H-36 |
| D-2 | views, readers/events-adapter.ts | Resolved 2026-12-04: the views adapter reads a gap's `missing_from` and `missing_to` first and `from` and `to` only when those are absent | `/read/gaps` carries both spellings; `/read/coverage` keeps `missing_from`/`missing_to` | H-37 (closed) |
| D-3 | views, readers/events-adapter.ts and agent-figures.ts | event name `agent.figures` (questions `events`, `after`, `gaps` now offered) | No producer sends `agent.figures`; the contract event is `status_header.figures` (vocabulary) | H-38 |

D-3 detail: `events`, `after`, and `gaps` are now answered by the read interface (H-29, H-30). The name `agent.figures` has no producer here; the contract's event is `status_header.figures`, and the figures answer reads that.

| ID | Consumer | Consumer reads | Contract says | Held row |
|---|---|---|---|---|
| D-4 | views, readers/events-adapter.ts (HELD_QUESTIONS) | questions `proposals`, `reviews`, `settings` | Read interface offers none of them (the offered list is the contract's) | H-40 |
| D-5 | views | question `workflows` and its rows | No such question or event name in the contract or vocabulary | H-41 |
| D-6 | views and the other consumers | the access token as a query value, a cookie from a stored login, and a token on a command line | The token is read from the Authorization header or the login cookie only; an address carrying `token` is refused with 400; the cookie expires and logout ends it; `--obs-token` is visible in the process list and the extension warns | H-42 |

D-4 and D-5 detail: the consumer lists these names as held questions; this component answers `unknown question` (404) for each, never an empty list. D-6 detail: the token cases are pinned by tests/no-token-in-address.test.ts, tests/lower-findings.test.ts and tests/bind.test.ts.
