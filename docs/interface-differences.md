# Interface differences with the telemetry and views builds

This component's spec (specs/001-events-from-record, contracts/) is the authority for the event form, the intake answer and the read questions. The two sibling builds should adapt to it. Read from their stand-ins on 2026-11-27, read only.

## Event form

| Field | This contract | Telemetry | Views |
|---|---|---|---|
| Producer identity | producer_id, producer_epoch, seq | same names | producer, epoch, sequence |
| Machine | machine_id | machine_id | machine |
| Time | occurred_at (text) | occurred_at | time (a number) |
| Session, project, task | session_id and payload fields | n/a | session, project, task (short names) |
| Version | envelope_version "1" | "1" | not stated |
| Tool calls | names tool.start and tool.end, outcome succeeded, failed or unknown | n/a | tool.start and tool.end with payload.call, payload.tool, outcome "ok" |

Action for views: map the short names to the contract names and read outcome "succeeded" where it now reads "ok".

## Intake answer

| | This contract | Telemetry expects |
|---|---|---|
| Shape | one batch answer: accepted (count), ignored (count), refused (list of index, source, refusal_reason) | one answer per event: `{answer: accepted}`, `{answer: ignored}` or `{answer: refused, reason}` |
| Reasons | refusal_reason: unknown_version, invalid_version, invalid_event | reason |

Action for telemetry: send a batch and read the per-index refusals; rename reason to refusal_reason.

## Read interface

| Question the sibling asks | In this contract? | State |
|---|---|---|
| lastArrival(source) (telemetry) | no; coverage gives the last arrival per machine and harness pair | held row H-24 |
| taskCalls(taskId) (telemetry) | no; "calls" answers by session | held row H-25 |
| taskOutcomes(taskId) (telemetry) | no; "outcomes" answers by session | held row H-25 |
| activity(q) (telemetry) | no | held row H-26 |
| events, after, gaps, subscribe (views, a store interface) | not a read question; the contract serves session, agent-figures, alerts, coverage, calls, utilization, outcomes and stalled. Gaps appear in coverage | views reads through a store interface that this contract does not publish |

Answer shape: this contract gives every value with state, source and observed_at. Telemetry expects `{state, age_seconds, data}`. Age is computed by the reader from observed_at; this component does not send it.

Nothing was added to the spec to meet these. Each missing question is a held row in specs/001-events-from-record/tasks.md quoting what the sibling asks for.
