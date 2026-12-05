These files are copies, byte for byte, of the consumers' own adapter sources, kept so the contract tests run
against what the consumers really do. Do not edit them; replace them from the source when the consumer changes.

| Copy | Source (stack/observability, current) |
|---|---|
| views/readers/events-adapter.ts | views, readers/events-adapter.ts |
| views/readers/tool-calls.ts | views, readers/tool-calls.ts |
| views/readers/agent-figures.ts | views, readers/agent-figures.ts |
| telemetry/src/events/adapter.ts | telemetry, src/events/adapter.ts |
| telemetry/src/events/read-client.ts | telemetry, src/events/read-client.ts |
| telemetry/src/model/time.ts | telemetry, src/model/time.ts |
| telemetry/src/model/values.ts | telemetry, src/model/values.ts |

Copied 2026-11-27; views/readers/events-adapter.ts replaced 2026-12-04 (the adapter binds `events`, `after` and `gaps` to this component's read interface). Replaced again 2026-12-04 (later): the adapter reads the `order=newest` window (`truncated`, `older_events`) and keeps what the last `events` read left out (`window()`). The consumers' fixture classes (their store and read fixtures) are code that imports their own
test clock and shells, so the adapters they feed are copied instead and driven by this component's real store.
Known differences between these consumers and the events contract are in docs/interface-differences.md.

The shared fixture of the events, after and gaps questions is `tests/fixtures/read-interface/events-after-gaps.json`. This repository owns it and
`tests/read-fixture-shared.test.ts` holds it to the real read service; the views read the same file from here (their `tests/evals/events-contract.test.ts`).
