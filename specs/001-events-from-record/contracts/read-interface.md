# Contract: Read Interface

**Standing**: agreed with the Harness (Harness REQ-172) and with Routing and capacity for the read edge (Routing REQ-119, REQ-120, REQ-122, REQ-131). Proposal for Voice (Voice REQ-090). Whether the orchestrator asks or is told is a NEEDS CLARIFICATION item of the spec; this contract follows the recorded recommendation, pull with an alert stream (research R-16).
**Direction**: this project answers; the orchestrator, Routing and capacity, Quartermaster, Voice and the liaison ask.
**Clauses**: REQ-082, REQ-083, REQ-084, REQ-085, REQ-124, REQ-129.

## Shape

- Offered both as a local service and as a command, with the same questions and the same answers (research R-16).
- Versioned: every answer names the interface version (REQ-082).
- Access by request header; no secret in any address (REQ-025).

## Questions

| Question | Answer |
|---|---|
| Session state | Session fields with state and age (REQ-082) |
| Agent figures | The figures of REQ-009, each a Reading |
| Alerts | Open alerts with delivery state |
| Coverage | Coverage entries; refused deliveries and unavailable sources, each with its source and reason; gaps; the `retention` setting with its standing (REQ-019, REQ-021, REQ-141, REQ-167) |
| Call rows | For a task, attempt or session |
| Events | Stored events in chronological order (`byTime`), in contract envelope shape, with optional `producer_id`, `session`, `kind`, and `limit` filters |
| After | Catch-up events for one producer strictly after `(producer_epoch, seq)`, ordered by `(producer_epoch, seq)` with no duplicates |
| Gaps | Open missing sequence ranges per producer and epoch (`producer_id`, `producer_epoch`, `from`, `to`, plus gap metadata) |

The exact list of questions for each consumer is the consumer's to accept.

## Answer rules

1. Every value is a Reading with `state`, `source` and `observed_at` (REQ-083).
2. A value older than the stale age is answered `stale` with its last known value (REQ-085).
3. When the store is unreachable the answer says `unavailable` and why; it never answers zero or empty in its place.
4. Failures are also sent on an alert stream so the asker does not have to poll for them (REQ-084). Held: whether the orchestrator is told at all is tasks.md H-2; until it is ruled no stream is built, failures are answered on the interface within the alert time, and alerts reach the operator through Living Documents.
5. A consumer needs none of this project's code to ask (REQ-124, REQ-129).

## Aggregate question

`/read/aggregate` answers three Readings: `agent_count`, `work_completed`, `tokens_per_second`.

- `agent_count`: sessions that started, did not end, and sent an event within the freshness window (setting `aggregate_freshness`, default 300 seconds, held as H-35). Sessions silent for longer are left out and counted in `excluded_stale`.
- `work_completed`: runs whose outcome is `succeeded`. Unavailable only when the store holds no events.
- `tokens_per_second`: the latest rate of each counted session, added, where that rate is itself inside the window. A rate given as a Reading uses its value when its state is `observed` or `estimated`. A rate that is not a usable number is left out and counted in `excluded_unusable`; it never nulls the sum.
- Empty or unusable data is `unavailable` with a `reason`, never an observed zero.

## Events, catch-up and gaps questions

These three questions expose stored envelope events and open sequence gaps for downstream consumers (such as views) through the same versioned, header-authenticated read interface and CLI command.

### `GET /read/events`

Returns `{ interface_version, question: "events", answered_at, events }`.

- `events`: stored events ordered chronologically via `byTime(store.allEvents())` (within each producer by `(producer_epoch, seq)`, merged across producers by `occurred_at` with deterministic tie-breaking).
- Each item uses the contract envelope shape (`envelope_version`, `producer_id`, `producer_epoch`, `seq`, `source`, `machine_id`, `occurred_at` as RFC 3339 text, `kind`, `name`, `payload`, `rebuilt`, and optional `harness`, `session_id`, `project_id`, `task_id`, `locator`, `semconv_version`). Text fields and payload values are redacted before leaving the service.
- Optional query parameters: `producer_id`, `session`, `kind`, `limit` (positive integer; invalid values return HTTP 400) and `order`.
- `order` is `oldest` or `newest`; any other value, an empty one included, returns HTTP 400 (`order must be oldest or newest`, the value is not echoed). Absent or `oldest`: the answer above, with `limit` keeping the oldest events and no further field, byte for byte as before.
- `order=newest`: the filters apply first, then the newest `limit` of the matching events are answered (all of them when there is no `limit`), still in the chronological order above. "Newest" is the latest instant `occurred_at` names, an offset read as the instant it names; two events at one instant are cut by `producer_id`, `producer_epoch` and `seq`, highest first, so the cut is the same on every read. The answer adds two fields: `truncated` (true when matching events older than the returned window exist) and `older_events` (how many matching events are older than the window; 0 when `truncated` is false). The store cuts the window by a query; the service does not load every event to answer it.
- A consumer that sends `order=newest` and gets an answer without `truncated` is talking to a read interface older than this clause, which ignores the parameter and answers the oldest events; it must treat that as an interface too old, not as a window.
- CLI equivalent: `events [--producer_id <id>] [--session <id>] [--kind <kind>] [--limit <n>] [--order oldest|newest]`.

### `GET /read/after`

Returns `{ interface_version, question: "after", answered_at, events }`.

- Required query parameters: `producer_id` (non-empty string), `producer_epoch` (non-negative integer), and `seq` (non-negative integer). Optional: `limit` (positive integer). Missing or non-numeric cursor parameters return HTTP 400 with an error message that does not echo untrusted values.
- Returns all stored events for `producer_id` strictly after `(producer_epoch, seq)`, meaning `producer_epoch > givenEpoch` or (`producer_epoch === givenEpoch` and `seq > givenSeq`), ordered by `(producer_epoch, seq)` ascending with zero duplicates. Handles epoch rollover without skipping `seq = 0` in a newer epoch.
- CLI equivalent: `after --producer_id <id> --producer_epoch <n> --seq <n> [--limit <n>]` (also accepts `--producer-id` and `--producer-epoch`).

### `GET /read/gaps`

Returns `{ interface_version, question: "gaps", answered_at, gaps }`.

- `gaps`: open missing sequence ranges computed by `gapsOf(store)` (excluding resolved out-of-order disorder records where nothing remains missing). Optional query parameter: `producer_id`.
- Each item carries `{ producer_id, producer_epoch, from, to }` alongside `missing_from`, `missing_to`, `found_at`, `disorder`, `recovered_from`, and `recovered_to`.
- CLI equivalent: `gaps [--producer_id <id>]`.

For all three questions, when the store cannot be read the service answers with `state: "unavailable"` and a `reason`, never an empty `events` or `gaps` list.
