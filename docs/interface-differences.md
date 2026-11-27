# Interface differences

The events contract (specs/001-events-from-record/contracts and data-model.md) is the authority. This page lists where a consumer departs from it. Each row is pinned by a test in tests/consumer-contracts.test.ts, which runs the consumers' own adapter sources (copied verbatim, tests/fixtures/consumers/SOURCE.md) against this component's real answers. This component does not edit the other components.

Fixed here (this component departed from its own contract): call rows lacked `tokens`, `attempt_id`, `session_id`, `task_id` and the other fields of the Call row. The calls answer now returns the joined call rows.

| ID | Consumer | Consumer reads | Contract says | Held row |
|---|---|---|---|---|
| D-1 | views, readers/tool-calls.ts | payload `call` and `tool` | Tool call: `tool_call_id`, `tool_name` (data-model.md) | H-36 |
| D-2 | views, readers/events-adapter.ts | gap `from`, `to` | Gap: `missing_from`, `missing_to` (data-model.md) | H-37 |
| D-3 | views, readers/events-adapter.ts and agent-figures.ts | questions `events`, `after`, `gaps`; event name `agent.figures` | Read interface offers neither; the event is `status_header.figures` (vocabulary) | H-29, H-30, H-38 |

D-3 detail: the three questions are already held (H-29 catch-up, H-30 gaps). The name `agent.figures` has no producer here; the contract's event is `status_header.figures`, and the figures answer reads that.
