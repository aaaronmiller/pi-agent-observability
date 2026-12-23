/**
 * server.ts — Bun HTTP + SSE + SQLite observability server.
 *
 * Single-file server. Hand-rolled routing. Uses bun:sqlite via db.ts.
 * The screen is served by the views part (views-server.ts), a separate process that passes requests through to this one.
 */

import { Database } from "bun:sqlite";
import * as path from "node:path";
import * as os from "node:os";
import { atomicWriteOwnerOnly, readFileNoFollow, tightenOwnerDir } from "../../adapters/shared/safe-fs.js";
import { createDb, prepare, toRow, toSessionRow, rowToSession, rowToEvent } from "./db.js";
import { MAX_REQUEST_BYTES } from "../../shared/types.js";
import type { ObsEvent } from "../../shared/types.js";
import { fromDurableEnvelope, isDurableEnvelope } from "./envelope.js";
import { openEventStore } from "./db.js";
import { ingestBatch } from "./intake.js";
import { replayRows, runReplay, skippedFrame } from "./stream-replay.js";
import { loadSettings, settingValue } from "./settings.js";
import { healthAnswer } from "./versions.js";
import { sessionStatsReadings } from "./read-interface/stats-readings.js";
import { createReadService } from "./read-interface/service.js";
import { staleSecondsFrom } from "./read-interface/answers.js";
import { resumeCommandsFor } from "../../adapters/registry.js";
import { redactValue, redactText } from "../../adapters/shared/redact.js";
import { bindPolicy, createAccess, isLoopbackAddress } from "./access.js";
import { WatchdogRunner } from "./watchdog/runner.js";
import { allRules } from "./watchdog/rules.js";
import { deliverAlerts } from "./watchdog/deliver.js";
import { MAX_BATCH } from "../../shared/envelope.js";
import { closedHoldSeconds } from "./hold-seconds.js";
import { UnreadTracker, unreadCap, kernelKeys, readKernelQueues, sampleOnce, nextDelayMs } from "./stream-unread.js";
import { IdleTracker, DEFAULT_STREAM_IDLE_MS } from "./stream-idle.js";
import { createGate, isHealthCheck, LimitError, limitResponse, limitsFromEnv, malformedRequest, readBodyLimited } from "./limits.js";
import { createHash } from "node:crypto";

// ─── Config ─────────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.OBS_PORT ?? "43190", 10);
const settingsResult = loadSettings({ file: process.env.OBS_SETTINGS_FILE });
if (!settingsResult.ok) { console.error(`  settings refused: ${settingsResult.reason}`); process.exit(1); }
const HOST = process.env.OBS_HOST ?? settingValue<string>(settingsResult.settings, "listen_address");
// Resolve database path: if OBS_DB_PATH env is set, use it as is.
// Otherwise, default to the "db/obs.db" directory relative to the project root.
const PROJECT_ROOT = path.resolve(import.meta.dir, "../..");
const DEFAULT_DB_PATH = path.join(PROJECT_ROOT, "db", "obs.db");
const DB_PATH = process.env.OBS_DB_PATH ?? DEFAULT_DB_PATH;
// Latest projects-view snapshot (scripts/projects-scan.ts), posted by the machine that holds the repos.
const PROJECTS_PATH = process.env.OBS_PROJECTS_PATH ?? path.join(path.dirname(DB_PATH), "projects.json");

// Ensure parent folder exists (e.g. "db/" directory) before initializing SQLite
tightenOwnerDir(path.dirname(DB_PATH)); // an owner-only folder, never a link
// The token comes only from the variable the setting names; there is no generated or default token.
const AUTH_TOKEN: string | null = process.env[settingValue<string>(settingsResult.settings, "access_token_variable")] || null;
const bindCheck = bindPolicy(HOST, AUTH_TOKEN);
if (!bindCheck.ok) { console.error(`  refusing to start: ${bindCheck.reason}`); process.exit(1); }
const READ_ONLY_TOKENS = (process.env[`${settingValue<string>(settingsResult.settings, "access_token_variable")}_READ_ONLY`] ?? "").split(",").map((t) => t.trim()).filter(Boolean);
const access = createAccess({ token: AUTH_TOKEN, readOnlyTokens: READ_ONLY_TOKENS, loopbackOnly: isLoopbackAddress(HOST) });
if (!AUTH_TOKEN) console.error(`  no access token is set in ${settingValue<string>(settingsResult.settings, "access_token_variable")}: every request that needs access will be refused`);
const VERSION = "0.1.0";

// ─── Init ───────────────────────────────────────────────────────────────────

// The new event store: a new file in owner-only local state, never the old store file (held H-13).
const eventStore = openEventStore(process.env.OBS_EVENT_STORE ?? settingValue<string>(settingsResult.settings, "store_path"));

// The watchdog runs inside this process; it adds no process of its own.
new WatchdogRunner(eventStore, allRules(settingValue<number>(settingsResult.settings, "alert_time"), settingValue<any[]>(settingsResult.settings, "source_list"), { toolFailureRepeat: settingValue<any>(settingsResult.settings, "tool_failure_repeat"), providerErrorBurst: settingValue<any>(settingsResult.settings, "provider_error_burst"), contextSharePercent: settingValue<number>(settingsResult.settings, "context_share_no_compaction") })).start();
setInterval(() => { void deliverAlerts(eventStore, settingValue<string | null>(settingsResult.settings, "living_documents_intake_address")).catch(() => {}); }, 30_000).unref?.();

const readService = createReadService({ partsRoot: process.env.OBS_PARTS_ROOT || null, eventsVersionFile: path.join(import.meta.dir, "VERSION"), store: () => eventStore, staleSeconds: staleSecondsFrom(settingValue<any[]>(settingsResult.settings, "source_list")), token: AUTH_TOKEN, readOnlyTokens: READ_ONLY_TOKENS, expectedPairs: settingValue<any>(settingsResult.settings, "expected_pairs"), aggregateFreshSeconds: settingValue<number>(settingsResult.settings, "aggregate_freshness"), retention: { value: settingValue(settingsResult.settings, "retention"), standing: settingsResult.settings.retention.standing } });

const db: Database = createDb(DB_PATH);
const q = prepare(db);
const startTime = Date.now();
/** A path as the banner shows it: relative to the home folder when it sits under it, otherwise just the file name. */
function shownPath(p: string): string {
  const home = os.homedir();
  const rel = path.relative(home, p);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? ["~", rel].join("/") : path.basename(p);
}

console.log(`\n  pi-observability server v${VERSION}`);
console.log(`  DB:    ${shownPath(DB_PATH)}\n`);

// ─── SSE subscriber registry ────────────────────────────────────────────────

interface SSESubscriber {
  id: number;
  /** Notices a reader that has stopped taking what is queued for it. */
  idle: IdleTracker;
  credential: string;
  release: (() => void) | null;
  /** Bytes handed to this stream in the current window, and when the window began. */
  windowBytes: number;
  windowStart: number;
  closed: boolean;
  /** Set when the stream was closed because it hit the replay cap or a byte budget: it no longer counts toward its credential's cap (it still counts in the total cap). */
  catchUp?: boolean;
  /** Bytes given to this stream that its reader has not taken, from the kernel's send queue (stream-unread.ts). */
  unread: UnreadTracker;
  /** The keys under which the kernel table shows this client's connection (address and port). */
  kernelKeys: string[];
  req?: Request;
  controller: ReadableStreamDefaultController<Uint8Array>;
  pool?: string;
  tag?: string;
  session_id?: string;
}

let nextSubId = 1;
const subscribers = new Map<number, SSESubscriber>();

// Caps on streams: in total and for one credential; a queue per stream that is bounded in bytes.
const envInt = (v: string | undefined, d: number) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.floor(x) : d; };
const CLOSED_STREAM_IDLE_S = closedHoldSeconds(process.env.OBS_CLOSED_STREAM_IDLE_S);
let httpServer: { timeout(req: Request, seconds: number): void } | null = null;
const MAX_STREAMS = envInt(process.env.OBS_MAX_STREAMS, 32);
const MAX_STREAMS_PER_TOKEN = envInt(process.env.OBS_MAX_STREAMS_PER_TOKEN, 8);
/** Most lingering streams closed at the end of a replay round that one credential may have: four times its cap, never more than half the total cap. */
const CATCH_UP_LINGER_MAX = Math.max(1, Math.min(4 * MAX_STREAMS_PER_TOKEN, Math.floor(MAX_STREAMS / 2)));
// The server hands a stream's bytes to the runtime's own send buffer, which it does not let us measure or bound, so the
// bound is on what one stream may be given: at most STREAM_QUEUE_BYTES in each STREAM_WINDOW_MS. A stream over that
// (a reader that does not keep up, or a flood) gets a closing frame and is closed; nothing more is buffered for it.
const STREAM_QUEUE_BYTES = envInt(process.env.OBS_STREAM_QUEUE_BYTES, 4 * 1024 * 1024);
const STREAM_WINDOW_MS = envInt(process.env.OBS_STREAM_WINDOW_MS, 10_000);
/**
 * The most bytes one stream may hold that its reader has not taken, counted from the last time the kernel showed the connection's send
 * queue empty. Default 8 MB: twice the 4 MB window budget, so a reader that keeps up (or one that stalls for a whole window) is never cut
 * by it, and a reader that has stopped is cut after at most two windows of feed instead of never; the runtime's buffer for one stream
 * then holds at most this much (and 32 streams at most 256 MB, where there was no bound). The budget above still bounds each window.
 */
const STREAM_UNREAD_BYTES = unreadCap(envInt(process.env.OBS_STREAM_UNREAD_BYTES, 8 * 1024 * 1024), STREAM_QUEUE_BYTES);
/** How often the kernel's connection table is read to see which streams' send queues are empty. */
const STREAM_SAMPLE_MS = envInt(process.env.OBS_STREAM_SAMPLE_MS, 250);
/** The client's address and port for each request, noted where the runtime tells it (the handler is not given the server). */
const clientPeers = new WeakMap<Request, { address: string; port: number }>();
/** A reader that leaves frames waiting this long without ever taking them is closed, and its slot freed. */
const STREAM_IDLE_MS = envInt(process.env.OBS_STREAM_IDLE_MS, DEFAULT_STREAM_IDLE_MS);

/** Who a stream belongs to, for the per-credential cap: a digest of the bearer value or the session cookie, never the value. */
function credentialKey(req: Request): string {
  const raw = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? /(?:^|;\s*)obs_session=([A-Za-z0-9_-]+)/.exec(req.headers.get("cookie") ?? "")?.[1] ?? "none";
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

/** Most stored events one reconnecting stream is replayed; past it (or past the stream budget) the stream is closed and the client reconnects with its last id. */
const REPLAY_MAX_EVENTS = envInt(process.env.OBS_REPLAY_MAX_EVENTS, 5000);
/** A Last-Event-ID that is a whole number; anything else means no replay. */
function parseLastEventId(raw: string | null): number | null {
  if (raw === null || !/^\d{1,15}$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

/**
 * Gives a reconnecting stream the stored events after `lastId` that match its filters, each with its id. It runs in the same turn that
 * registers the stream, before any other event can be ingested, so a live event can neither be missed nor repeated. Replay is bounded by
 * the stream budget and by REPLAY_MAX_EVENTS: past either the stream is closed with a closing frame, and the client's next reconnect,
 * with the last id it received, carries on from there.
 */
function replayTo(sub: SSESubscriber, lastId: number) {
  runReplay({
    rows: replayRows(db, { last: lastId, pool: sub.pool, session: sub.session_id, tag: sub.tag, limit: REPLAY_MAX_EVENTS + 1, queueBytes: STREAM_QUEUE_BYTES }),
    maxEvents: REPLAY_MAX_EVENTS,
    queueBytes: STREAM_QUEUE_BYTES,
    frameOf: (row) => row.payload_json === null ? null : `id: ${row.rid}\nevent: event\ndata: ${JSON.stringify(rowToEvent(row))}\n\n`,
    windowBytes: () => sub.windowBytes,
    push: (frame, first) => pushSSE(sub, frame, first, true),
    close: (reason) => closeSubscriber(sub, reason, true),
  });
}

function addSubscriber(
  controller: ReadableStreamDefaultController<Uint8Array>,
  credential: string,
  release: (() => void) | null,
  pool?: string,
  tag?: string,
  session_id?: string,
  req?: Request,
): number {
  const id = nextSubId++;
  subscribers.set(id, { id, controller, credential, release, windowBytes: 0, windowStart: Date.now(), closed: false, unread: new UnreadTracker(), kernelKeys: req && clientPeers.has(req) ? kernelKeys(clientPeers.get(req)!.address, clientPeers.get(req)!.port) : [], req, pool, tag, session_id, idle: new IdleTracker(STREAM_IDLE_MS) });
  return id;
}

/** Forgets a stream and gives its in-flight slot back; safe to call twice. */
function removeSubscriber(id: number) {
  const sub = subscribers.get(id);
  if (!sub) return;
  subscribers.delete(id);
  dbg(`sub ${id} removed, slot released`);
  try { sub.release?.(); } catch { /* released already */ }
}

/**
 * Closes a stream with a clear closing frame and ends its response at once; nothing more is sent to it. The frames already queued
 * for it are delivered first. Its slot is given back CLOSED_STREAM_IDLE_S seconds later, not at once: freeing it at once would let a
 * client that never reads open a new stream every round while the old sockets (and their queued bytes) stay open. A stream closed because
 * its replay reached the replay cap or the byte budget (`catchUp`; not a live stream that stopped reading, which keeps its slot) is the normal end of one round of catching up: the client reconnects at once with
 * its last id, so it does not count toward its credential's cap while it lingers (the total cap still counts it, which bounds the sockets).
 */
const DEBUG_STREAM = process.env.OBS_DEBUG_STREAM === "1";
/** Timestamped stderr line for the stream probe; silent unless OBS_DEBUG_STREAM=1. */
const dbg = (msg: string) => { if (DEBUG_STREAM) console.error(`[stream-debug ${new Date().toISOString()}] server: ${msg}`); };

function closeSubscriber(sub: SSESubscriber, reason = "stream closed", catchUp = false) {
  if (sub.closed) return;
  sub.closed = true;
  sub.catchUp = catchUp;
  dbg(`sub ${sub.id} close decided: ${reason}; queued=${sub.controller.desiredSize === null ? "n/a" : STREAM_QUEUE_BYTES - sub.controller.desiredSize} windowBytes=${sub.windowBytes} idle_s=${CLOSED_STREAM_IDLE_S}`);
  try { sub.controller.enqueue(new TextEncoder().encode(`event: closed\ndata: ${JSON.stringify({ reason })}\n\n`)); } catch { removeSubscriber(sub.id); return; }
  // The response is ended in the same breath as the closing frame. It cannot wait for a timer: on Bun 1.3.14 a close() or error() that comes
  // after the client has drained everything already sent is never written, and the connection then stays open for ever (seen on an idle
  // 20-core machine, 5 of 5 runs; a close() before the client drains is written when it does). Frames queued before this are still
  // delivered first. Ending the stream makes the runtime stop reporting the client's going, so the slot cannot follow the socket: it is
  // held for CLOSED_STREAM_IDLE_S seconds, which still stops a client that never reads from opening a new stream every round, and the
  // runtime's per-request idle timer is set to the same limit for a client that never reads the rest.
  try { sub.controller.close(); dbg(`sub ${sub.id} closing frame queued and controller.close() ran`); } catch (e) { dbg(`sub ${sub.id} controller.close() threw: ${e}`); }
  try { if (sub.req && httpServer) { httpServer.timeout(sub.req, CLOSED_STREAM_IDLE_S); dbg(`sub ${sub.id} per-request idle time set to ${CLOSED_STREAM_IDLE_S} s`); } } catch { removeSubscriber(sub.id); return; }
  const t = setTimeout(() => removeSubscriber(sub.id), CLOSED_STREAM_IDLE_S * 1000);
  (t as any).unref?.();
}

/** Gives one subscriber an SSE-formatted frame, within its byte budget for the window (`ignoreWindow`: the first replay frame, which must get through; `catchUp`: the frame is part of a replay, so a close for the budget is the end of a round of catching up). Returns false when the stream is closed. */
function pushSSE(sub: SSESubscriber, data: string, ignoreWindow = false, catchUp = false): boolean {
  if (sub.closed) return false;
  const now = Date.now();
  if (now - sub.windowStart >= STREAM_WINDOW_MS) { sub.windowStart = now; sub.windowBytes = 0; }
  let frame = new TextEncoder().encode(data);
  // One frame bigger than the whole budget is never sent: the stream is told it was skipped (a few bytes) and stays open.
  // The skipped frame keeps the event's id, so a client that reconnects with its last id moves past it.
  if (frame.byteLength > STREAM_QUEUE_BYTES) frame = new TextEncoder().encode(skippedFrame(/^id: (\d+)\n/.exec(data)?.[1]));
  // The runtime's own queue, where it reports one: a stream whose queue is full is a reader that is not reading.
  if (sub.controller.desiredSize !== null && sub.controller.desiredSize <= 0) { closeSubscriber(sub, "reader is not keeping up with the events sent", catchUp); return false; }
  if (!ignoreWindow && sub.windowBytes + frame.byteLength > STREAM_QUEUE_BYTES) { closeSubscriber(sub, "reader is not keeping up with the events sent", catchUp); return false; }
  if (sub.unread.wouldBe(frame.byteLength) > STREAM_UNREAD_BYTES) { closeSubscriber(sub, "reader has not taken the last bytes sent (unread bytes over the cap)"); return false; }
  try { sub.controller.enqueue(frame); } catch { closeSubscriber(sub); return false; }
  sub.windowBytes += frame.byteLength;
  sub.unread.give(frame.byteLength);
  return true;
}

/** Broadcast an event to all SSE subscribers matching the event's pool/tags/session. */
function broadcastEvent(event: ObsEvent, rowId: number | bigint) {
  const payload = JSON.stringify(event);
  // The id is the event's row number in the store: it only grows, and a stream opened with Last-Event-ID replays from it.
  const frame = `id: ${rowId}\nevent: event\ndata: ${payload}\n\n`;
  for (const sub of subscribers.values()) {
    if (sub.pool && sub.pool !== event.pool) continue;
    if (sub.tag && (!event.tags || !event.tags.includes(sub.tag))) continue;
    if (sub.session_id && sub.session_id !== event.session_id) continue;
    pushSSE(sub, frame);
  }
}

// Which streams' send queues are empty, read from the kernel's connection table (see stream-unread.ts): one read per tick for all
// streams, off the event loop, and the tick slows down when a read is slow. Where the table cannot be read no stream is credited, so
// each is bounded by what it has been given in total (README, held row H-56).
const sampleLoop = async () => {
  let took = 0;
  try {
    const port = (httpServer as any)?.port as number | undefined;
    if (port && subscribers.size > 0) took = await sampleOnce(() => readKernelQueues(port), [...subscribers.values()].map((v) => ({ keys: v.kernelKeys, tracker: v.unread })));
  } catch { /* try again next tick */ }
  (setTimeout(sampleLoop, nextDelayMs(STREAM_SAMPLE_MS, took)) as any).unref?.();
};
(setTimeout(sampleLoop, STREAM_SAMPLE_MS) as any).unref?.();

// A heartbeat on every stream: it also finds a connection that has gone away, which is only seen when something is written to it.
setInterval(() => {
  const ping = ": ping\n\n";
  for (const sub of subscribers.values()) {
    if (!sub.closed && sub.controller.desiredSize !== null && sub.idle.observe(STREAM_QUEUE_BYTES - sub.controller.desiredSize, Date.now())) { closeSubscriber(sub, "reader stopped reading"); continue; }
    pushSSE(sub, ping);
  }
}, envInt(process.env.OBS_STREAM_HEARTBEAT_MS, 15_000));

// ─── Helpers ────────────────────────────────────────────────────────────────

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-content-type-options": "nosniff" },
  });
}

function textResponse(body: string, status: number, contentType: string): Response {
  return new Response(body, {
    status,
    headers: { "content-type": contentType, "x-content-type-options": "nosniff" },
  });
}

function checkAuth(req: Request): boolean {
  return access.check(req).ok;
}

/**
 * Ingest a single event: insert into DB, upsert session, broadcast to SSE.
 * Returns the event_id if ingested, null if duplicate.
 */
function ingestEvent(event: ObsEvent): string | null {
  const row = toRow(event);
  const result = q.insertEvent.run(row);
  const isNew = result.changes > 0;

  if (isNew) {
    q.upsertSession.run(toSessionRow(event));
  } else {
    q.upsertSessionNoBump.run(toSessionRow(event));
  }

  if (isNew) {
    broadcastEvent(event, result.lastInsertRowid);
  }

  return isNew ? event.event_id : null;
}

/** Every text field of a legacy event is scrubbed before it is stored: key-shaped values and home folders are removed. */
function scrubLegacy(evt: any): void {
  for (const k of ["event_id", "type", "ts", "session_id", "cwd", "session_file", "agent_name", "pool", "model", "provider"]) {
    if (typeof evt[k] === "string") evt[k] = redactText(evt[k]);
  }
  if (Array.isArray(evt.tags)) evt.tags = evt.tags.map((t: unknown) => (typeof t === "string" ? redactText(t) : t));
  evt.payload = redactValue(evt.payload) as any;
}

// ─── Request body reader with size cap ─────────────────────────────────────

const LIMITS = limitsFromEnv(process.env, MAX_REQUEST_BYTES);
const gate = createGate(LIMITS);

async function readBody(req: Request): Promise<string> {
  return new TextDecoder().decode(await readBodyLimited(req, LIMITS));
}

// ─── Routing helpers ────────────────────────────────────────────────────────

/** Match /sessions/<session_id>/events */
function matchSessionEvents(pathname: string): string | null {
  const m = pathname.match(/^\/sessions\/([^/]+)\/events$/);
  return m ? m[1] : null;
}

/** Match /sessions/<session_id>/stats */
function matchSessionStats(pathname: string): string | null {
  const m = pathname.match(/^\/sessions\/([^/]+)\/stats$/);
  return m ? m[1] : null;
}

/** Match /sessions/<session_id> (detail, no trailing path) */
function matchSessionDetail(pathname: string): string | null {
  const m = pathname.match(/^\/sessions\/([^\/]+)$/);
  return m ? m[1] : null;
}

/** Match /sessions/<session_id>/resume */
function matchSessionResume(pathname: string): string | null {
  const m = pathname.match(/^\/sessions\/([^\/]+)\/resume$/);
  return m ? m[1] : null;
}

// ─── Main handler ───────────────────────────────────────────────────────────

async function handle(req: Request, client = "unknown"): Promise<Response> {
  const url = new URL(req.url);
  const pathname = url.pathname;
  const method = req.method.toUpperCase();

  if (!req.headers.get("host")) return jsonResponse({ error: "a Host header is required" }, 400);
  if (!access.hostOk(req)) return jsonResponse({ error: "host not allowed" }, 403);
  if (!access.originOk(req)) return jsonResponse({ error: "cross-origin requests are refused" }, 403);

  // OPTIONS — CORS preflight
  if (method === "OPTIONS") return access.preflight();

  // Login: a bearer header once, then a session cookie. GET answers whether this browser is signed in.
  if (pathname === "/logout" && method === "POST") return access.logout(req);
  if (pathname === "/login") {
    if (method === "POST") return access.login(req);
    return access.check(req).ok ? jsonResponse({ ok: true }) : jsonResponse({ error: "unauthorized" }, 401);
  }

  // ── Unauthenticated routes ─────────────────────────────────────────────
  if (pathname === "/health") {
    if (method !== "GET") return jsonResponse({ error: "method not allowed" }, 405);

    try {
      const totals = q.countTotals.get() as any; // the first store, from before the event contract; the event store is counted beside it
      return jsonResponse({
        version: VERSION,
        ...healthAnswer({ root: process.env.OBS_PARTS_ROOT || null, eventsFile: path.join(import.meta.dir, "VERSION") }, {
          uptime_s: Math.round((Date.now() - startTime) / 1000), events_total: (totals.events_total ?? 0) + eventStore.countEvents(), sessions_total: (totals.sessions_total ?? 0) + eventStore.countSessions(),
        }),
      });
    } catch (err: any) {
      return jsonResponse({ ok: false, error: err.message }, 500);
    }
  }

  if (pathname === "/favicon.ico") {
    return new Response(null, { status: 204 });
  }

  // The read interface does its own access check: header only, loopback Host.
  if (pathname.startsWith("/read/")) return readService.handle(req);

  // ── Auth wall for everything else ──────────────────────────────────────
  if (!checkAuth(req)) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }
  // A read-only credential reads and never writes: every method but GET needs the full credential.
  if (method !== "GET" && method !== "HEAD") {
    const w = access.checkWrite(req);
    if (!w.ok) return jsonResponse({ error: w.reason === "read_only" ? "this credential is read-only" : "unauthorized" }, w.reason === "read_only" ? 403 : 401);
  }

  // ── POST /events ───────────────────────────────────────────────────────
  if (pathname === "/events" && method === "POST") {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err: any) {
      return err instanceof LimitError ? limitResponse(err.status) : jsonResponse({ error: "invalid request" }, 400);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return jsonResponse({ error: "invalid JSON" }, 400);
    }

    // Events in the versioned envelope go to the new intake and its store (contracts/event-envelope.md).
    // The answer to a batch of such events is the intake answer; a batch is all one form or all the other.
    const list = Array.isArray(parsed) ? parsed : [parsed];
    if (list.some((e: any) => e && typeof e === "object" && "envelope_version" in e)) {
      if (list.length > MAX_BATCH) return jsonResponse({ error: "batch too large" }, 413);
      return jsonResponse(ingestBatch(eventStore, list, { sources: settingValue<any[]>(settingsResult.settings, "source_list"), redact: (p) => redactValue(p) as Record<string, unknown> }));
    }

    // Durable-agent-core envelopes arrive in their own shape; map them onto ObsEvents first.
    const events: ObsEvent[] = (Array.isArray(parsed) ? parsed : [parsed]).map((e: any) =>
      isDurableEnvelope(e) ? fromDurableEnvelope(e) : e,
    );
    const ingested: string[] = [];
    const rejected: string[] = [];

    for (const evt of events) {
      if (!evt || typeof evt !== "object" || !evt.event_id || !evt.type) {
        rejected.push(evt?.event_id ?? "unknown");
        continue;
      }
      // Normalize defaults
      evt.pool = evt.pool ?? "default";
      evt.tags = evt.tags ?? [];
      // A missing sequence is not 0 (stack constitution IV): the event is refused.
      if (!Number.isSafeInteger(evt.seq)) { rejected.push(evt.event_id); continue; }
      evt.cwd = evt.cwd ?? "";
      scrubLegacy(evt);

      const ingestedId = ingestEvent(evt as ObsEvent);
      if (ingestedId) {
        ingested.push(ingestedId);
      } else {
        rejected.push(evt.event_id);
      }
    }

    return jsonResponse({ ingested: ingested.length, rejected });
  }

  // ── GET /sessions ──────────────────────────────────────────────────────
  if (pathname === "/sessions" && method === "GET") {
    const pool = url.searchParams.get("pool") ?? "";
    const tag = url.searchParams.get("tag") ?? "";
    const since = url.searchParams.get("since") ?? "";
    const searchQ = url.searchParams.get("q") ?? "";
    const model = url.searchParams.get("model") ?? "";
    const provider = url.searchParams.get("provider") ?? "";
    const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "50", 10), 200);
    const offset = Math.max(parseInt(url.searchParams.get("offset") ?? "0", 10), 0);

    try {
      // Use search query when search text or model/provider filters are present
      let rows: any[];
      if (searchQ || model || provider) {
        rows = q.searchSessions.all({
          $pool: pool,
          $tag: tag,
          $model: model,
          $provider: provider,
          $q: searchQ ? `%${searchQ}%` : "",
          $limit: limit,
          $offset: offset,
        }) as any[];
      } else {
        rows = q.listSessions.all({ $pool: pool, $tag: tag, $limit: limit, $offset: offset }) as any[];
      }

      // Filter by `since` in application code (optional low-frequency filter)
      const sessions = rows
        .filter((r) => !since || r.last_ts >= since)
        .map(rowToSession);

      return jsonResponse({ sessions });
    } catch (err: any) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // ── GET /sessions/filters (distinct models + providers) ────────────
  if (pathname === "/sessions/filters" && method === "GET") {
    try {
      const models = (q.distinctModels.all() as any[]).map(r => r.model).filter(Boolean);
      const providers = (q.distinctProviders.all() as any[]).map(r => r.provider).filter(Boolean);
      return jsonResponse({ models, providers });
    } catch (err: any) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // ── GET /sessions/:session_id/events ───────────────────────────────────
  const sidEvents = matchSessionEvents(pathname);
  if (sidEvents && method === "GET") {
    const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "200", 10), 1000);
    const beforeSeq = url.searchParams.get("before_seq");
    const sinceSeq = url.searchParams.get("since_seq");
    const type = url.searchParams.get("type") ?? "";

    try {
      if (sinceSeq !== null) {
        // Forward resync: seq > since_seq, ascending
        const rows = q.getSessionEventsSince.all({
          $session_id: sidEvents,
          $limit: limit,
          $since_seq: parseInt(sinceSeq, 10),
          $type: type,
        }) as any[];
        return jsonResponse({ events: rows.map(rowToEvent) });
      }

      const rows = q.getSessionEvents.all({
        $session_id: sidEvents,
        $limit: limit,
        $before_seq: beforeSeq ? parseInt(beforeSeq, 10) : null,
        $type: type,
      }) as any[];

      const events = rows.map(rowToEvent);
      // Return in ascending seq order for display
      events.reverse();
      return jsonResponse({ events });
    } catch (err: any) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // ── GET /sessions/:session_id/stats ────────────────────────────────────
  const sidStats = matchSessionStats(pathname);
  if (sidStats && method === "GET") {
    try {
      const row = q.getSessionStats.get({ $session_id: sidStats }) as any;
      const ctx = q.getSessionContext.get({ $session_id: sidStats }) as any;
      return jsonResponse(sessionStatsReadings(sidStats, row, ctx, new Date().toISOString()));
    } catch (err: any) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // ── GET /sessions/:session_id (detail) ───────────────────────────────
  const sidDetail = matchSessionDetail(pathname);
  if (sidDetail && method === "GET") {
    try {
      const session = q.getSession.get({ $session_id: sidDetail }) as any;
      if (!session) return jsonResponse({ error: "session not found" }, 404);
      return jsonResponse({
        session_id: session.session_id,
        pool: session.pool,
        agent_name: session.agent_name,
        cwd: session.cwd,
        session_file: session.session_file,
        provider: session.provider,
        model: session.model,
        first_ts: session.first_ts,
        last_ts: session.last_ts,
        event_count: session.event_count,
        tags: JSON.parse(session.tags_json || "[]"),
      });
    } catch (err: any) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // ── POST /sessions/:session_id/resume ─────────────────────────────────
  // Generates a resume command for the given session.
  const sidResume = matchSessionResume(pathname);
  if (sidResume && method === "POST") {
    try {
      const session = q.getSession.get({ $session_id: sidResume }) as any;
      if (!session) return jsonResponse({ error: "session not found" }, 404);

      const pool = (session.pool || "").toLowerCase();
      const agentName = (session.agent_name || "").toLowerCase();
      const sessionFile = session.session_file || "";
      const sid = session.session_id;

      // Build the appropriate resume command based on pool/agent
      const commands = resumeCommandsFor({ sid, pool, agentName, sessionFile });

      return jsonResponse({
        session_id: sid,
        pool: session.pool,
        agent_name: session.agent_name,
        session_file: sessionFile,
        commands,
      });
    } catch (err: any) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // ── POST /projects, GET /projects (projects view, OBS phase 4) ─────────
  if (pathname === "/projects" && method === "POST") {
    let parsed: any;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch (err: any) {
      if (err instanceof LimitError) return limitResponse(err.status);
      return jsonResponse({ error: "invalid JSON" }, 400);
    }
    if (!parsed || !Array.isArray(parsed.projects) || typeof parsed.generatedAt !== "string" ||
        parsed.projects.some((p: any) => !p || typeof p.name !== "string")) {
      return jsonResponse({ error: "expected {generatedAt, projects: [{name, ...}]}" }, 400);
    }
    const snapshot = { ...(redactValue(parsed) as Record<string, unknown>), receivedAt: new Date().toISOString() }; // key-shaped values and home folders are removed before the snapshot is kept
    try { atomicWriteOwnerOnly(PROJECTS_PATH, JSON.stringify(snapshot)); } catch { return jsonResponse({ error: "the snapshot file was refused" }, 500); }
    return jsonResponse({ stored: parsed.projects.length, receivedAt: snapshot.receivedAt });
  }

  if (pathname === "/projects" && method === "GET") {
    let text: string | null;
    try { text = readFileNoFollow(PROJECTS_PATH, MAX_REQUEST_BYTES * 4); } catch { return jsonResponse({ error: "the snapshot file was refused" }, 500); }
    if (text === null) return jsonResponse({ projects: [], generatedAt: null, receivedAt: null });
    return new Response(text, {
      headers: { "content-type": "application/json" },
    });
  }

  // ── GET /events/stream (SSE) ──────────────────────────────────────────
  if (pathname === "/events/stream" && method === "GET") {
    const streamPool = url.searchParams.get("pool") ?? undefined;
    const streamTag = url.searchParams.get("tag") ?? undefined;
    const streamSession = url.searchParams.get("session_id") ?? undefined;

    // Over a cap: refused with the fixed busy answer. A stream also holds one in-flight slot for its whole life.
    const credential = credentialKey(req);
    let mineCount = 0, mineCatchUp = 0;
    for (const sub of subscribers.values()) if (sub.credential === credential) { if (sub.catchUp) mineCatchUp++; else mineCount++; }
    // Streams closed at the end of a replay round do not count toward the per-credential cap, but they are bounded on their own: one credential
    // may have at most CATCH_UP_LINGER_MAX of them lingering (they expire after CLOSED_STREAM_IDLE_S), and they count in the total cap.
    if (subscribers.size >= MAX_STREAMS || mineCount >= MAX_STREAMS_PER_TOKEN || mineCatchUp >= CATCH_UP_LINGER_MAX) return limitResponse(503);
    // Streams live long, so they have their own budget (the caps above) and never hold a slot of the request gate:
    // a full set of streams cannot refuse or delay an emit or an ordinary read.
    const release = null;

    let subId: number | undefined;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        subId = addSubscriber(controller, credential, release, streamPool, streamTag, streamSession, req);
        // Initial hello
        const hello = JSON.stringify({ server: "pi-observability", version: VERSION });
        pushSSE(subscribers.get(subId)!, `retry: 5000\nevent: hello\ndata: ${hello}\n\n`);
        const lastId = parseLastEventId(req.headers.get("last-event-id"));
        if (lastId !== null) replayTo(subscribers.get(subId)!, lastId);
      },
      cancel() {
        if (subId !== undefined) { const sub = subscribers.get(subId); if (sub) sub.closed = true; removeSubscriber(subId); }
      },
    }, { highWaterMark: STREAM_QUEUE_BYTES, size: (chunk) => chunk?.byteLength ?? 1 });

    // A client that goes away frees its slot and its queue at once, not at the next write.
    req.signal.addEventListener("abort", () => { const sub = subId === undefined ? undefined : subscribers.get(subId); if (sub) { sub.closed = true; removeSubscriber(sub.id); } }, { once: true });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "connection": "keep-alive",
      },
    });
  }

  // ── 404 ─────────────────────────────────────────────────────────────────
  return jsonResponse({ error: "not found" }, 404);
}

// ─── Boot ───────────────────────────────────────────────────────────────────

httpServer = Bun.serve({
  port: PORT,
  hostname: HOST,
  idleTimeout: 30,
  fetch: async (req, server) => {
    if (malformedRequest(req)) return jsonResponse({ error: "bad request" }, 400);
    // The liveness check costs almost nothing and must answer while slow bodies hold every slot.
    const release = isHealthCheck(req) ? () => {} : gate.enter(server.requestIP(req)?.address ?? "unknown", access.check(req).ok);
    if (!release) return limitResponse(503);
    let r: Response;
    const peer = server.requestIP(req);
    if (peer) clientPeers.set(req, { address: peer.address, port: peer.port });
    try { r = await handle(req, server.requestIP(req)?.address ?? "unknown"); } catch (err) { r = err instanceof LimitError ? limitResponse(err.status) : jsonResponse({ error: "internal error" }, 500); } finally { release(); }
    try { r.headers.set("x-content-type-options", "nosniff"); } catch { /* a response whose headers are fixed already carries its own */ }
    return r;
  },
});

console.log(`  Listening on http://${HOST}:${PORT}`);
console.log(access.banner({ host: HOST, port: PORT, storePath: "the new owner-only event store" }));
