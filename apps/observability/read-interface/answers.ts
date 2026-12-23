/** The answers of the read interface (contracts/read-interface.md): every value is a Reading. */
import { readFileSync } from "node:fs";
import type { EventStore, StoredEvent } from "../db.js";
import { gapsOf, type Gap } from "../watchdog/gaps.js";
import { callRows } from "../readers/call-join.js";
import { coverageEntries } from "../watchdog/coverage.js";
import { STATES } from "../../../shared/envelope.js";
import { applyStaleness, conflicting, makeReading, type Reading } from "../../../shared/reading.js";
import { redactText, redactValue } from "../../../adapters/shared/redact.js";

export type Ctx = {
  nowMs: number;
  /** Seconds after which a reading from this source is stale: twice its reporting interval, else five minutes. */
  staleSeconds: (source: string) => number;
  retention?: { value: unknown; standing: string };
  /** The `expected_pairs` setting: null means every pair that has sent an event (provisional, H-20). */
  expectedPairs?: [string, string][] | null;
  /** Seconds of silence after which a running session is left out of the aggregate. */
  aggregateFreshSeconds?: number;
};

/** A value a producer reported as a Reading of its own ({ value, state, observed_at, reason? }) keeps that state. */
function ownReading(v: unknown): { value: any; state: Reading["state"]; observed_at?: string; reason?: string; last_known_value?: any } | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as any;
  return typeof o.state === "string" && (STATES as readonly string[]).includes(o.state) && "value" in o ? o : null;
}

const rd = (e: StoredEvent, subject: string, measure: string, value: any, ctx: Ctx): Reading => {
  const own = ownReading(value);
  // The word "unavailable" sent as a value says nothing was reported: it is not an observation.
  if (!own && value === "unavailable") return makeReading({ subject, measure, value: null, state: "unavailable", source: e.source, observed_at: e.occurred_at, reason: "the producer reported it as unavailable" });
  const base = own
    ? makeReading({ subject, measure, value: own.value, state: own.state, source: e.source, observed_at: own.observed_at ?? e.occurred_at, ...(own.reason ? { reason: own.reason } : {}), ...(own.last_known_value !== undefined ? { last_known_value: own.last_known_value } : {}) })
    : makeReading({ subject, measure, value, state: "observed", source: e.source, observed_at: e.occurred_at });
  return applyStaleness(base, ctx.nowMs, ctx.staleSeconds(e.source));
};

const gone = (subject: string, measure: string, ctx: Ctx): Reading =>
  makeReading({ subject, measure, value: null, state: "unavailable", source: "events", observed_at: new Date(ctx.nowMs).toISOString() });

const latestWith = (events: StoredEvent[], key: string): StoredEvent | undefined =>
  [...events].reverse().find((e) => e.payload && key in e.payload);

export const SESSION_FIELDS = ["model", "provider", "effort", "session_class"] as const;
export const AGENT_FIGURES = ["context_window_size", "context_in_use", "compaction_level", "compaction_count", "tokens_used", "tokens_per_second", "provider_latency", "running_time"] as const;

/**
 * The events of a session in the order they happened. Within one producer that is epoch then sequence, whatever its
 * clock says (a clock can step back); the producers are then merged by the instant each stream's next event names,
 * the clock serving only to place one producer against another.
 *
 * Tie rule (review 4, finding 7), when two producers' next events name the same instant: a session.start goes first, any other event
 * next, a session.end last, so the order never makes a session look running that has an end at the same instant; after that the
 * producer name decides, so the order is the same on every read. Each pi process is its own producer, so concurrent processes are
 * different streams and never sorted by epoch against each other.
 */
const tieRank = (e: StoredEvent): number => (e.name === "session.start" ? 0 : e.name === "session.end" ? 2 : 1);
export function byTime(events: StoredEvent[]): StoredEvent[] {
  const streams = new Map<string, StoredEvent[]>();
  for (const e of events) { const q = streams.get(e.producer_id) ?? []; q.push(e); streams.set(e.producer_id, q); }
  for (const q of streams.values()) q.sort((a, b) => a.producer_epoch - b.producer_epoch || a.seq - b.seq);
  const instant = (e: StoredEvent) => { const t = Date.parse(e.occurred_at); return Number.isNaN(t) ? Infinity : t; };
  const out: StoredEvent[] = [];
  const heads = [...streams.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  const pos = new Map<string, number>(heads.map(([k]) => [k, 0]));
  for (let left = events.length; left > 0; left--) {
    let best: string | null = null;
    for (const [k, q] of heads) {
      const i = pos.get(k)!;
      if (i >= q.length) continue;
      if (best === null) { best = k; continue; }
      const b = streams.get(best)![pos.get(best)!];
      const ti = instant(q[i]), tb = instant(b);
      if (ti < tb || (ti === tb && tieRank(q[i]) < tieRank(b))) best = k; // heads are in producer order, so a full tie keeps the earlier name
    }
    out.push(streams.get(best!)![pos.get(best!)!]);
    pos.set(best!, pos.get(best!)! + 1);
  }
  return out;
}

export function sessionAnswer(store: EventStore, session: string, ctx: Ctx) {
  const events = byTime(store.eventsOfSession(session));
  if (events.length === 0) return { found: false, readings: [] as Reading[] };
  const readings: Reading[] = [];
  for (const f of SESSION_FIELDS) {
    const e = latestWith(events, f);
    readings.push(e ? rd(e, session, f, e.payload[f], ctx) : gone(session, f, ctx));
  }
  const last = events[events.length - 1];
  readings.push(rd(last, session, "last_event_at", last.occurred_at, ctx));
  const identity = events.map((e) => ({ producer_id: e.producer_id, producer_epoch: e.producer_epoch, seq: e.seq, name: e.name, occurred_at: e.occurred_at }));
  return { found: true, readings, events: identity };
}

const HEADER_EVENT = "status_header.figures";

/**
 * The eight agent figures (REQ-009), each a Reading marked measured or declared. A declared figure comes from the agent's
 * status header; a measured one from an adapter. Both given and different: `conflicting`, the declared value kept as the
 * last known value (REQ-156). An agent whose replies carry no header is reported in `header` (REQ-156).
 */
export function agentFiguresAnswer(store: EventStore, session: string, ctx: Ctx) {
  const events = byTime(store.eventsOfSession(session));
  const measuredEvents = events.filter((e) => e.name !== HEADER_EVENT);
  const headerEvents = events.filter((e) => e.name === HEADER_EVENT);
  const declaredOf = (f: string): Reading | null => {
    for (let i = headerEvents.length - 1; i >= 0; i--) {
      const own = ownReading((headerEvents[i].payload as any)?.fields?.[f]);
      if (own && own.state !== "unavailable") return { ...rd(headerEvents[i], session, f, (headerEvents[i].payload as any).fields[f], ctx), basis: "declared" };
    }
    return null;
  };
  const readings = AGENT_FIGURES.map((f): Reading => {
    const e = latestWith(measuredEvents, f);
    const measured: Reading | null = e ? { ...rd(e, session, f, e.payload[f], ctx), basis: "measured" } : null;
    const declared = declaredOf(f);
    if (measured && declared && measured.value !== declared.value) return { ...conflicting(declared, measured), basis: "measured" };
    return measured ?? declared ?? gone(session, f, ctx);
  });
  const last = headerEvents[headerEvents.length - 1];
  const header_state = last ? String((last.payload as any).header_state ?? "unavailable") : "absent";
  return {
    found: events.length > 0, readings,
    header: { header_state, replies_with_header: headerEvents.filter((e) => (e.payload as any).header_state === "parsed").length, lacks_header: !headerEvents.some((e) => (e.payload as any).header_state === "parsed") },
  };
}

export function alertsAnswer(store: EventStore) {
  return { alerts: store.alerts() };
}

export function coverageAnswer(store: EventStore, ctx: Ctx) {
  return {
    entries: coverageEntries(store, ctx.nowMs, ctx.staleSeconds(""), ctx.expectedPairs ?? null),
    refusals: store.refusals(),
    invalid_sources: invalidSources(store),
    unavailable_sources: unavailableSources(store),
    unknown_kinds: store.unknownKinds(),
    gaps: gapsOf(store),
    retention: ctx.retention ?? null,
  };
}

/** Call rows (data-model.md, Call row): every value a Reading, with the session, task and attempt each row belongs to. */
export function callsAnswer(store: EventStore, filter: { session?: string; task?: string; attempt?: string }, ctx: Ctx) {
  const at = new Date(ctx.nowMs).toISOString();
  const calls = callRows(store, () => at).filter((r) =>
    (!filter.session || r.session_id === filter.session) && (!filter.task || r.task_id === filter.task) && (!filter.attempt || r.attempt_id === filter.attempt));
  return { calls, readings: [] as Reading[], ctx_at: at };
}

export function utilizationAnswer(store: EventStore, ctx: Ctx) {
  const latest = new Map<string, StoredEvent>();
  for (const e of byTime(store.allEvents().filter((x) => x.name === "host.reading"))) latest.set(e.machine_id, e);
  // A source whose feed stopped reads unavailable for its machines, never idle (REQ-125).
  const down = new Set(unavailableSources(store).map((u) => u.source));
  return {
    readings: [...latest.values()].map((e) => down.has(e.source)
      ? makeReading({ subject: e.machine_id, measure: "load", value: null, state: "unavailable", source: e.source, observed_at: e.occurred_at, reason: "source_stopped" })
      : rd(e, e.machine_id, "load", e.payload.load ?? null, ctx)),
  };
}

export function outcomesAnswer(store: EventStore, ctx: Ctx) {
  return { readings: byTime(store.allEvents().filter((x) => x.name === "run.outcome")).map((e) => rd(e, e.session_id ?? "unknown", "run_outcome", e.payload.outcome ?? null, ctx)) };
}

export function stalledAnswer(store: EventStore) {
  const open = store.db.query("SELECT rule, subject, raised_at FROM alerts WHERE rule IN ('agent_silent','agent_failed') AND closed_at IS NULL ORDER BY raised_at").all() as any[];
  return { readings: open.map((a) => makeReading({ subject: a.subject, measure: a.rule, value: "open", state: "observed", source: "events-watchdog", observed_at: a.raised_at })) };
}

/** Twice the source's reporting interval; five minutes where none is stated (REQ-085). */
export function staleSecondsFrom(list: { source: string; interval_seconds?: number }[]): (source: string) => number {
  const m = new Map(list.map((x) => [x.source, x.interval_seconds]));
  return (source) => { const i = m.get(source); return typeof i === "number" && i > 0 ? i * 2 : 300; };
}

/** Sources whose events were refused, with the reason and how many (REQ-167). */
function invalidSources(store: EventStore) {
  const by = new Map<string, { source: string; refusal_reason: string; count: number; last_at: string }>();
  for (const r of store.refusals()) {
    const k = `${r.source}|${r.refusal_reason}`;
    const cur = by.get(k);
    by.set(k, { source: r.source, refusal_reason: r.refusal_reason, count: (cur?.count ?? 0) + 1, last_at: cur && cur.last_at > r.received_at ? cur.last_at : r.received_at });
  }
  return [...by.values()];
}

/** Sources a reader could not read, with the reason, until the source has an event newer than the gap. */
function unavailableSources(store: EventStore) {
  const gaps = store.allEvents().filter((e) => e.name === "gap.found" && typeof (e.payload as any).source === "string" && typeof (e.payload as any).reason === "string");
  const latest = new Map<string, { source: string; reason: string; since: string }>();
  for (const g of gaps) {
    const p = g.payload as any;
    const cur = latest.get(p.source);
    if (!cur || cur.since < g.occurred_at) latest.set(p.source, { source: p.source, reason: p.reason, since: g.occurred_at });
  }
  return [...latest.values()].filter((u) => {
    const row = store.db.query("SELECT MAX(received_at) AS m FROM events WHERE source = $s").get({ $s: u.source } as any) as any;
    return !row?.m || row.m < u.since;
  });
}

/** Resolves one log position of one session to its text, or null when the log cannot be read. */
export type LocatorResolver = (loc: { harness: string; session_id: string; position: number }) => string | null;

/** A resolver for a session log kept as one JSON record per line; `first` is the position of the first line. */
export function jsonlLogResolver(pathOf: (session_id: string) => string | null, first = 1): LocatorResolver {
  return ({ session_id, position }) => {
    try {
      const path = pathOf(session_id);
      if (!path) return null;
      const line = readFileSync(path, "utf8").split("\n").filter((l) => l.length > 0)[position - first];
      return line ?? null;
    } catch { return null; }
  };
}

/** Content is fetched through the locator from the session's own log; when the log is gone it is `unavailable` (REQ-006). */
export function contentByLocator(locator: string, resolve: LocatorResolver, at: string): Reading {
  const m = /^([A-Za-z0-9._:-]+?):([A-Za-z0-9._:-]+)#(\d+)$/.exec(locator);
  const unavailable = (reason: string) => makeReading({ subject: locator.slice(0, 80), measure: "content", value: null, state: "unavailable", source: "session-log", observed_at: at, reason });
  if (!m) return unavailable("not a locator");
  const text = resolve({ harness: m[1], session_id: m[2], position: Number(m[3]) });
  return text === null ? unavailable("the session's own record could not be read") : makeReading({ subject: locator, measure: "content", value: text, state: "observed", source: "session-log", observed_at: at });
}

/** Skill load and outcome events (REQ-123), in producer order, for one skill or all. */
export function skillEventsAnswer(store: EventStore, skill?: string) {
  const rows = store.allEvents().filter((e) => (e.name === "skill.loaded" || e.name === "skill.outcome") && (!skill || (e.payload as any).skill === skill));
  rows.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.seq - b.seq);
  return {
    events: rows.map((e) => ({
      name: e.name, skill: (e.payload as any).skill ?? null, outcome: (e.payload as any).outcome ?? null, session: (e.payload as any).session ?? null,
      occurred_at: e.occurred_at, source: e.source, state: "observed" as const,
    })),
  };
}

export const AGGREGATE_MEASURES = ["agent_count", "work_completed", "tokens_per_second"] as const;

/** Seconds of silence after which a running session no longer counts as running (the `aggregate_freshness` setting; provisional, H-35). */
export const DEFAULT_AGGREGATE_FRESH_SECONDS = 300;

/**
 * The three figures other projects ask for (REQ-129). Definitions (contracts/read-interface.md, Aggregate):
 * - agent_count: sessions that started, have not ended, and sent an event within the freshness window. Sessions silent
 *   for longer are not counted; how many were left out is `excluded_stale`.
 * - work_completed: run outcomes that succeeded, each run once. Unavailable when the store holds no events at all or no run.outcome event ever arrived (H-39).
 * - tokens_per_second: the latest rate of each counted session, added, where that rate is itself inside the window.
 *   A rate given as a Reading uses its value when its state is observed or estimated. A rate that is not a usable number
 *   is left out and counted in `excluded_unusable`; it never nulls the sum. With no usable rate the answer is unavailable.
 * Empty or unusable data is `unavailable` with a reason, never an observed zero.
 */
export function aggregateAnswer(store: EventStore, ctx: Ctx) {
  const fresh = (ctx.aggregateFreshSeconds ?? DEFAULT_AGGREGATE_FRESH_SECONDS) * 1000;
  const events = byTime(store.allEvents());
  const at = new Date(ctx.nowMs).toISOString();
  // A session is running when the last of its starts and ends, in the order they happened (`events` is in that order: sequence within a
  // producer, the clock only placing one producer against another), is a start; so one resumed under the same id counts again, and an
  // end whose clock reads earlier than its start still ends the session.
  const running = new Map<string, boolean>();
  const lastAt = new Map<string, number>();
  const instant = (e: StoredEvent) => {
    // The time an event names is trusted no further than the time it arrived: a clock in the future cannot keep a session live.
    const t = Date.parse(e.occurred_at), r = Date.parse(e.received_at);
    return Number.isNaN(t) ? NaN : Number.isNaN(r) ? t : Math.min(t, r);
  };
  const started = new Set<string>();
  for (const e of events) {
    if (!e.session_id) continue;
    const t = instant(e);
    if (e.name === "session.start") { started.add(e.session_id); running.set(e.session_id, true); }
    if (e.name === "session.end") running.set(e.session_id, false);
    if (!Number.isNaN(t) && t > (lastAt.get(e.session_id) ?? -Infinity)) lastAt.set(e.session_id, t);
  }
  const open = [...started].filter((x) => running.get(x) === true);
  const live = open.filter((x) => ctx.nowMs - (lastAt.get(x) ?? -Infinity) <= fresh);
  const excluded_stale = open.length - live.length;
  const latestOf = (evs: StoredEvent[]) => evs.reduce<string>((m, e) => (e.occurred_at > m ? e.occurred_at : m), "");
  const out = (measure: string, value: number, evs: StoredEvent[], extra: Record<string, number>): Reading & { age_seconds: number } => {
    const observed_at = latestOf(evs) || at;
    const r = applyStaleness(makeReading({ subject: "fleet", measure, value, state: "observed", source: "events", observed_at }), ctx.nowMs, Math.max(ctx.staleSeconds("events"), fresh / 1000));
    return { ...r, ...extra, age_seconds: Math.max(0, Math.round((ctx.nowMs - Date.parse(observed_at)) / 1000)) } as any;
  };
  const none = (measure: string, reason: string, extra: Record<string, number> = {}) =>
    ({ ...makeReading({ subject: "fleet", measure, value: null, state: "unavailable", source: "events", observed_at: at, reason }), ...extra, age_seconds: 0 }) as Reading & { age_seconds: number };

  // the figure was observed when its freshest session was last heard from
  const startEvents = events.filter((e) => live.includes(e.session_id ?? "") && Date.parse(e.occurred_at) === lastAt.get(e.session_id ?? ""));
  const agent_count = events.length === 0 ? none("agent_count", "no events have been received")
    : live.length === 0 ? none("agent_count", started.size === 0 ? "no session has started" : "every running session is silent past the freshness window", { excluded_stale })
    : out("agent_count", live.length, startEvents, { excluded_stale });

  // Outcomes are counted once per run: a run id seen again is the same outcome sent twice. Until some producer sends
  // a run.outcome event at all, the figure cannot rise, so it is unavailable and says why (held H-39), never an observed zero.
  const outcomes = events.filter((e) => e.name === "run.outcome");
  const seenRuns = new Set<string>();
  const done = outcomes.filter((e) => {
    if ((e.payload as any).outcome !== "succeeded") return false;
    const id = (e.payload as any).run_id ?? (e.payload as any).run ?? (e.payload as any).outcome_id;
    if (typeof id !== "string" || id === "") return true;
    const k = `${e.session_id ?? ""}\u0000${id}`;
    if (seenRuns.has(k)) return false;
    seenRuns.add(k);
    return true;
  });
  const work_completed = events.length === 0 ? none("work_completed", "no events have been received")
    : outcomes.length === 0 ? none("work_completed", "no producer has sent a run.outcome event (held row H-39), so this figure cannot be counted")
    : out("work_completed", done.length, done, {});

  let excluded_unusable = 0, rate_stale = 0;
  const used: StoredEvent[] = [];
  let total = 0;
  for (const sid of live) {
    const e = latestWith(events.filter((x) => x.session_id === sid), "tokens_per_second");
    if (!e) continue;
    if (ctx.nowMs - Date.parse(e.occurred_at) > fresh) { rate_stale++; continue; }
    const raw = (e.payload as any).tokens_per_second;
    const own = ownReading(raw);
    const v = own ? (own.state === "observed" || own.state === "estimated" ? own.value : null) : raw;
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) { total += v; used.push(e); } else excluded_unusable++;
  }
  const extra = { excluded_stale: excluded_stale + rate_stale, excluded_unusable };
  const tokens_per_second = used.length === 0
    ? none("tokens_per_second", live.length === 0 ? "no running agent" : "no running agent has a usable, fresh rate", extra)
    : out("tokens_per_second", total, used, extra);
  return { readings: [agent_count, work_completed, tokens_per_second] };
}

/** The same three, answered unavailable when the store cannot be read. */
export function aggregateUnavailable(ctx: Ctx, reason: string) {
  const at = new Date(ctx.nowMs).toISOString();
  return { readings: AGGREGATE_MEASURES.map((m) => ({ ...makeReading({ subject: "fleet", measure: m, value: null, state: "unavailable", source: "events", observed_at: at, reason }), age_seconds: 0 })) };
}

export type ContractEvent = {
  envelope_version: string;
  producer_id: string;
  producer_epoch: number;
  seq: number;
  source: string;
  machine_id: string;
  occurred_at: string;
  kind: string;
  name: string;
  payload: Record<string, unknown>;
  rebuilt: boolean;
  harness?: string;
  session_id?: string;
  project_id?: string;
  task_id?: string;
  locator?: string;
  semconv_version?: string;
};

const CONTRACT_OPTIONAL_TEXT = ["harness", "session_id", "project_id", "task_id", "locator", "semconv_version"] as const;

/** Maps a stored event to the contract envelope shape, scrubbing any secret-like text or payload values. */
export function toContractEvent(e: StoredEvent): ContractEvent {
  const out: ContractEvent = {
    envelope_version: e.envelope_version,
    producer_id: redactText(e.producer_id),
    producer_epoch: e.producer_epoch,
    seq: e.seq,
    source: redactText(e.source),
    machine_id: redactText(e.machine_id),
    occurred_at: e.occurred_at,
    kind: redactText(e.kind),
    name: redactText(e.name),
    payload: (redactValue(e.payload) ?? {}) as Record<string, unknown>,
    rebuilt: e.rebuilt === true,
  };
  for (const k of CONTRACT_OPTIONAL_TEXT) {
    if (e[k] !== undefined && e[k] !== null) out[k] = redactText(e[k]!);
  }
  return out;
}

const CONTRACT_KEPT = 12_000;
const contractKept = new WeakMap<EventStore, Map<string, { of: string; event: ContractEvent }>>();

/**
 * `toContractEvent` for the newest window, which every screen asks for again and again: a stored event does not change, so its scrubbed
 * form is kept, the oldest dropped first. The arrival time and the rebuilt mark are compared, so a row written anew is scrubbed anew.
 */
function toContractEvents(store: EventStore, events: StoredEvent[]): ContractEvent[] {
  let kept = contractKept.get(store);
  if (!kept) contractKept.set(store, (kept = new Map()));
  const out = events.map((e) => {
    const key = `${e.producer_id}\u0000${e.producer_epoch}\u0000${e.seq}`;
    const of = `${e.received_at}\u0000${e.rebuilt === true}`;
    const known = kept!.get(key);
    if (known?.of === of) return known.event;
    const event = toContractEvent(e);
    kept!.delete(key);
    kept!.set(key, { of, event });
    return event;
  });
  for (const key of kept.keys()) { if (kept.size <= CONTRACT_KEPT) break; kept.delete(key); }
  return out;
}

export type EventsFilter = {
  producer_id?: string;
  session?: string;
  kind?: string;
  limit?: number;
  /** `newest`: the newest `limit` events (all when no limit), still in chronological order, with `truncated` and `older_events` in the answer. Absent: the answer as it always was. */
  order?: "newest";
};

/** Stored events in chronological order (`byTime`), optionally filtered and capped, in ContractEvent shape. */
export function eventsAnswer(store: EventStore, filter: EventsFilter = {}) {
  if (filter.order === "newest") {
    const w = store.latestEvents({ producer_id: filter.producer_id, session_id: filter.session, kind: filter.kind, limit: filter.limit });
    return { events: toContractEvents(store, byTime(w.events)), truncated: w.older > 0, older_events: w.older };
  }
  let rows = byTime(store.allEvents());
  if (filter.producer_id) rows = rows.filter((e) => e.producer_id === filter.producer_id);
  if (filter.session) rows = rows.filter((e) => e.session_id === filter.session);
  if (filter.kind) rows = rows.filter((e) => e.kind === filter.kind);
  if (filter.limit !== undefined) rows = rows.slice(0, filter.limit);
  return { events: rows.map(toContractEvent) };
}

export type AfterCursor = {
  producer_id: string;
  producer_epoch: number;
  seq: number;
  limit?: number;
};

/** Catch-up events for one producer strictly after `(producer_epoch, seq)`, ordered by `(producer_epoch, seq)` with no duplicates. */
export function afterAnswer(store: EventStore, cursor: AfterCursor) {
  const rows = store.allEvents()
    .filter((e) =>
      e.producer_id === cursor.producer_id
      && (e.producer_epoch > cursor.producer_epoch || (e.producer_epoch === cursor.producer_epoch && e.seq > cursor.seq)))
    .sort((a, b) => a.producer_epoch - b.producer_epoch || a.seq - b.seq);
  const seen = new Set<string>();
  const events: ContractEvent[] = [];
  for (const e of rows) {
    const key = `${e.producer_epoch}/${e.seq}`;
    if (seen.has(key)) continue;
    seen.add(key);
    events.push(toContractEvent(e));
    if (cursor.limit !== undefined && events.length >= cursor.limit) break;
  }
  return { events };
}

export type ReadGap = Gap & { from: number; to: number };

/** Open missing sequence ranges per producer and epoch, exposing both `{ from, to }` and `{ missing_from, missing_to }`. */
export function gapsAnswer(store: EventStore, filter: { producer_id?: string } = {}) {
  let rows = gapsOf(store).filter((g) => !g.disorder);
  if (filter.producer_id) rows = rows.filter((g) => g.producer_id === filter.producer_id);
  const gaps: ReadGap[] = rows.map((g) => ({
    producer_id: redactText(g.producer_id),
    producer_epoch: g.producer_epoch,
    from: g.missing_from,
    to: g.missing_to,
    missing_from: g.missing_from,
    missing_to: g.missing_to,
    found_at: g.found_at,
    disorder: g.disorder,
    recovered_from: g.recovered_from,
    recovered_to: g.recovered_to,
  }));
  return { gaps };
}
