/** The answers of the read interface (contracts/read-interface.md): every value is a Reading. */
import { readFileSync } from "node:fs";
import type { EventStore, StoredEvent } from "../db.js";
import { gapsOf } from "../watchdog/gaps.js";
import { coverageEntries } from "../watchdog/coverage.js";
import { STATES } from "../../../shared/envelope.js";
import { applyStaleness, conflicting, makeReading, type Reading } from "../../../shared/reading.js";

export type Ctx = {
  nowMs: number;
  /** Seconds after which a reading from this source is stale: twice its reporting interval, else five minutes. */
  staleSeconds: (source: string) => number;
  retention?: { value: unknown; standing: string };
  /** The `expected_pairs` setting: null means every pair that has sent an event (provisional, H-20). */
  expectedPairs?: [string, string][] | null;
};

/** A value a producer reported as a Reading of its own ({ value, state, observed_at, reason? }) keeps that state. */
function ownReading(v: unknown): { value: any; state: Reading["state"]; observed_at?: string; reason?: string; last_known_value?: any } | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as any;
  return typeof o.state === "string" && (STATES as readonly string[]).includes(o.state) && "value" in o ? o : null;
}

const rd = (e: StoredEvent, subject: string, measure: string, value: any, ctx: Ctx): Reading => {
  const own = ownReading(value);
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
 * the clock serving only to place one producer against another, with the producer name breaking a tie.
 */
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
      if (best === null || instant(q[i]) < instant(streams.get(best)![pos.get(best)!])) best = k; // heads are in producer order, so a tie keeps the earlier name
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

export function callsAnswer(store: EventStore, filter: { session?: string; task?: string; attempt?: string }, ctx: Ctx) {
  const all = store.allEvents().filter((e) => e.name === "model.call" || e.name === "gateway.call");
  const rows = all.filter((e) => (!filter.session || e.session_id === filter.session) && (!filter.task || e.task_id === filter.task));
  return { calls: rows.map((e) => ({ call_id: e.payload.call_id ?? `${e.producer_id}:${e.producer_epoch}:${e.seq}`, source: e.source, occurred_at: e.occurred_at })), readings: [] as Reading[], ctx_at: new Date(ctx.nowMs).toISOString() };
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

/** The three figures other projects ask for (REQ-129): agents running, runs that succeeded, and the latest tokens per second of each running agent added together. */
export function aggregateAnswer(store: EventStore, ctx: Ctx) {
  const events = byTime(store.allEvents());
  const started = new Set<string>(), ended = new Set<string>();
  const lastAt = new Map<string, string>();
  for (const e of events) {
    if (!e.session_id) continue;
    if (e.name === "session.start") started.add(e.session_id);
    if (e.name === "session.end") ended.add(e.session_id);
    lastAt.set(e.session_id, e.occurred_at);
  }
  const running = [...started].filter((x) => !ended.has(x));
  const latestOf = (evs: StoredEvent[]) => evs.reduce<string>((m, e) => (e.occurred_at > m ? e.occurred_at : m), "");
  const done = events.filter((e) => e.name === "run.outcome" && (e.payload as any).outcome === "succeeded");
  const tps = running.map((sid) => latestWith(events.filter((e) => e.session_id === sid), "tokens_per_second")).filter((e): e is StoredEvent => !!e);
  const mk = (measure: string, value: number, evs: StoredEvent[], source: string): Reading & { age_seconds: number } => {
    const observed_at = latestOf(evs) || new Date(ctx.nowMs).toISOString();
    const r = applyStaleness(makeReading({ subject: "fleet", measure, value, state: "observed", source, observed_at }), ctx.nowMs, ctx.staleSeconds(source));
    return { ...r, age_seconds: Math.max(0, Math.round((ctx.nowMs - Date.parse(observed_at)) / 1000)) };
  };
  const startEvents = events.filter((e) => e.name === "session.start" && running.includes(e.session_id ?? ""));
  return {
    readings: [
      mk("agent_count", running.length, startEvents, "events"),
      mk("work_completed", done.length, done, "events"),
      mk("tokens_per_second", tps.reduce((t, e) => t + Number((e.payload as any).tokens_per_second), 0), tps, "events"),
    ],
  };
}

/** The same three, answered unavailable when the store cannot be read. */
export function aggregateUnavailable(ctx: Ctx, reason: string) {
  const at = new Date(ctx.nowMs).toISOString();
  return { readings: AGGREGATE_MEASURES.map((m) => ({ ...makeReading({ subject: "fleet", measure: m, value: null, state: "unavailable", source: "events", observed_at: at, reason }), age_seconds: 0 })) };
}
