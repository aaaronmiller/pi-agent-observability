# Events part

The events part takes events from every producer, keeps them in an owner-only SQLite store, raises alerts on silence and failure, and answers questions through the read interface. It is one of five parts of the Observability project (telemetry, views, events, reporting, evaluation). The screen is the views part, a separate process.

## Quick start

```bash
cd apps/observability
bun install

# The access token comes only from the variable the access_token_variable setting names (OBS_AUTH_TOKEN by default).
# There is no default token and none is generated.
export OBS_AUTH_TOKEN="<a long random value you choose>"

# Events part
bun run server.ts

# Views part, in a second terminal: serves the screen and passes requests through to the events part
OBS_EVENTS_URL=http://127.0.0.1:43190 bun run views-server.ts
```

Stopping the views part never stops intake: events are stored, and the screen shows them when the views part starts again.

## Access

- The token travels only in the `Authorization: Bearer` request header, or in a session cookie. It is refused in an address (`400` from the read interface) and is never printed or logged.
- Sign in once with `POST /login` and the header; the answer sets a session cookie that the screen keeps.
- A bind to any address other than loopback needs a token you configured of at least 16 characters; otherwise the part refuses to start.
- Cross-origin requests are refused, and the Host header must be a loopback name when bound to loopback.
- A read-only credential may read and never write: list them, comma separated, in the variable named like the access variable plus `_READ_ONLY` (each at least 16 characters). Any request but a read is refused with `403`.

## Settings

Settings load from the file named by `OBS_SETTINGS_FILE` (optional); anything unset keeps its default. Each setting is marked in its own record as from the record, estimated or provisional.

| Setting | Default |
|---|---|
| `alert_time` | 120 seconds |
| `stale_age` | twice the source's interval, else 300 seconds |
| `retention` | none (no end) |
| `tool_failure_repeat` | 3 failures within 600 seconds |
| `provider_error_burst` | 5 within 300 seconds |
| `context_share_no_compaction` | 90 percent |
| `capture_buffer_size` | 50 MiB per machine |
| `short_generation_time` | 50 milliseconds |
| `access_token_variable` | `OBS_AUTH_TOKEN` |
| `listen_address` | `127.0.0.1` |
| `local_state_folder`, `store_path` | under `XDG_STATE_HOME/observability-events` |
| `machine_id` | generated once, kept in the state folder |
| `source_list` | empty: every source that has sent an event; a list limits intake to the sources named |
| `expected_pairs` | empty: every pair that has sent an event |
| `living_documents_intake_address`, `gateway_record_location` | none |

Environment: `OBS_PORT` (43190), `OBS_HOST`, `OBS_EVENT_STORE`, `OBS_SETTINGS_FILE`, `OBS_LOCAL_STATE`, `OBS_PARTS_ROOT` (the folder holding the five parts for the version answer). Views part: `OBS_VIEWS_PORT` (43191), `OBS_VIEWS_HOST`, `OBS_EVENTS_URL`.

## The envelope

`POST /events` takes one event or an array. Each event has `envelope_version` ("1"), the key `producer_id`, `producer_epoch`, `seq`, then `source`, `machine_id`, `occurred_at`, `kind`, `name` and a `payload` object; `harness`, `session_id`, `project_id`, `task_id`, `semconv_version`, `locator` and `rebuilt` are optional. The seven kinds are `gate`, `steering`, `recovery`, `delegation`, `risk`, `discovery` and `placement`; any other kind is stored, flagged and counted per source. A redelivered event is a no-op. A refusal names one of three reasons: `unknown_version`, `invalid_version`, `invalid_event`. The published forms are in `forms/`, written by `scripts/write-forms.ts`.

## The read interface

Every answer is a list of readings, each with a value, a state (`observed`, `estimated`, `stale`, `unavailable`, `conflicting`), a source and an observation time. An unavailable value is `null`, never zero.

Questions: `session`, `agent-figures`, `alerts`, `coverage`, `calls`, `utilization`, `outcomes`, `stalled`, `tool-calls`, `versions`, `skill-events`, `aggregate`, `events`, `after`, `gaps`. `events` takes `producer_id`, `session`, `kind`, `limit` and `order` (`oldest`, the default, or `newest`: the newest `limit` events in chronological order, with `truncated` and `older_events` in the answer); the contract page has the rest.

```bash
# As a service
curl -s -H "Authorization: Bearer $OBS_AUTH_TOKEN" "http://127.0.0.1:43190/read/aggregate"

# As a command, with the same questions and answers, straight from the store file
bun run apps/observability/read-interface/command.ts session --session <session-id> --store <path-to-events.sqlite>
```

The command exits 0 when answered, 2 when the question is refused and 3 when the store cannot be reached.

## Part versions

Each part keeps a `VERSION` file; this part's is `apps/observability/VERSION`. `GET /health` and the `versions` question answer the five versions, with `absent` for a part whose folder is missing. The health route carries versions and counts only, no token, path or secret.

## Tests

```bash
bun test   # from the repository root
```

The tests start `bun` as a child process, so `bun` must be on `PATH`. Every test that starts a server or a process sets its own timeout, no test asserts a median or a wall-clock rate, and tests that need a server use a random loopback port and stop it by its handle. Known gap: the stream idle close does not work on the current Bun (held row H-51); its live test, `tests/stream-idle-live.test.ts`, is declared `test.failing` and will fail, as a cue to make it a plain test, on the day the server closes a stalled reader.

A stream closed for not keeping up gets its closing frame and its response is ended in the same moment (on Bun 1.3.14 a later `close()` is not written once the client has drained what was sent). Its slot is held for `OBS_CLOSED_STREAM_IDLE_S` seconds (default 10, at least 1 and at most 255; a fraction is rounded up and 1 stays 1; a finite value above 255 is 255; zero, a negative value, a non-number, Infinity and a value too big to be a number such as 1e400 mean the default; 0x10 is read as 16; the parser is `hold-seconds.ts`) and then given back, so a client that never reads cannot open a new stream every round. The runtime's idle timer for that response is set to the same time: a client that reads again within it receives every queued byte (up to a whole 4 MB budget, more than the kernel socket buffer holds) and the closing frame, and a socket that never reads is ended by the server at about that time.

Resuming a stream: every event frame on `/events/stream` starts with an `id:` line, the event's row number in the event store (it only grows; the `hello` and heartbeat frames carry none). A stream opened with a `Last-Event-ID` header first replays the stored events after that id that match the stream's `pool`, `tag` and `session_id` filters, then goes live, with no duplicate and no gap (replay and registration happen in one turn, before any other event can be stored). A replay larger than the stream budget (`OBS_STREAM_QUEUE_BYTES`) or `OBS_REPLAY_MAX_EVENTS` (5000) is cut there and the stream is closed with a closing frame; reconnecting with the last id received carries on, and every round sends at least one frame (a stored event larger than the whole budget is sent as a `skipped` frame that carries its id, as on the live path). The `tag` filter is matched in the store, so untagged rows between the last id and the next tagged one do not end the replay; rows are read lazily and stop at the budget, and a payload larger than the budget is not loaded. The id is the `id` column of the event table (INTEGER PRIMARY KEY AUTOINCREMENT): never reused, unchanged by VACUUM, and an older store is migrated at start with its ids kept. A stream closed at the end of a replay round does not hold its credential's slot while it lingers (bounded: four times the per-credential cap, at most half the total cap, held row H-57); a live stream closed for not reading keeps its slot for `OBS_CLOSED_STREAM_IDLE_S`. A `Last-Event-ID` that is not a whole number is ignored. Limits: only events stored in the original event table are streamed and replayed (events in the versioned envelope form are not streamed live at all, so they are not replayed); a replayed event has an empty `cwd` because the store does not keep it; an id from before the event store was replaced is not detected (held row H-55).

Unread bytes per stream: besides the window budget (`OBS_STREAM_QUEUE_BYTES`, 4 MB per `OBS_STREAM_WINDOW_MS`), a stream may hold at most `OBS_STREAM_UNREAD_BYTES` (default 8 MB; never below `OBS_STREAM_QUEUE_BYTES`) that its reader has not taken; past that it is closed with the same closing frame (reason "reader has not taken the last bytes sent (unread bytes over the cap)"). A reader that stopped and is fed below the budget rate used to be buffered without limit by the runtime (RSS 62 to 210 MB in 25 s); in the test it is now closed after 8 MB and the server grows by under 40 MB. The default is twice the window budget, so a reader that keeps up, or one that stalls for a whole window, is never cut by it; the worst case for the runtime's buffers is then 8 MB per stream (256 MB for all 32 streams, where there was no bound). Nothing Bun 1.3.14 reports can measure this (`desiredSize`, pull-based streams, direct-stream `write` and `flush` all look the same for a reading and a paused client; only `node:http` shows it), so the figure comes from the kernel: every `OBS_STREAM_SAMPLE_MS` (250) the server reads `/proc/net/tcp` and `/proc/net/tcp6`, and a connection whose send queue is empty has taken everything given so far. A stream is matched to its connection by the client's address and port (IPv4, IPv4-mapped and IPv6 rows are all read; rows of connections that are ending are ignored), so another client cannot make it look drained or full. The unread figure is the bytes given since the queue was last seen empty, counting only bytes given before the previous tick (a byte given in the tick of the reading may still be in the runtime), so a reader that empties the kernel queue at the instants of the readings cannot hide what the runtime still holds. One read of the table serves all streams, is made without blocking the server, and the tick slows (to at most 5 s) when a read is slow. Limits: Linux only; where the table cannot be read, or a stream has no row, nothing is credited and the stream is closed after `OBS_STREAM_UNREAD_BYTES` in total, then reconnects with its last event id and carries on (stated limit, not silent); a stream that is never fed more than heartbeats is still not closed (the idle close, held row H-51 part 1, remains); a reader that is fed 8 MB within about two ticks is closed even if it reads (it is past the window budget anyway); a reader on a high-latency link that is fed steadily and never shows an empty send queue at a sample is also cut at the cap although it reads (held row H-57, declared-failing test).
