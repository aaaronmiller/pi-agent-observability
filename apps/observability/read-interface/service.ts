/**
 * The read interface as a local service (contracts/read-interface.md). Access by request header
 * only: a token in the address is refused. The Host header must be a loopback name. When the store
 * cannot be read, the answer says `unavailable` and why; it never answers zero or empty instead.
 */
import { timingSafeEqual } from "node:crypto";
import type { EventStore } from "../db.js";
import { partVersions } from "../versions.js";
import { toolReport } from "./tool-calls.js";
import { agentFiguresAnswer, alertsAnswer, callsAnswer, coverageAnswer, outcomesAnswer, aggregateAnswer, aggregateUnavailable, sessionAnswer, skillEventsAnswer, stalledAnswer, utilizationAnswer, type Ctx } from "./answers.js";

export const READ_INTERFACE_VERSION = "1";
export const READ_QUESTIONS = ["session", "agent-figures", "alerts", "coverage", "calls", "utilization", "outcomes", "stalled", "tool-calls", "versions", "skill-events", "aggregate"] as const;

export type ReadServiceOptions = {
  store: () => EventStore;
  token: string | null;
  /** Credentials that may read and never write (REQ-124). */
  readOnlyTokens?: string[];
  now?: () => number;
  staleSeconds?: (source: string) => number;
  retention?: Ctx["retention"];
  expectedPairs?: Ctx["expectedPairs"];
  /** Seconds of silence after which a running session is left out of the aggregate (setting `aggregate_freshness`). */
  aggregateFreshSeconds?: number;
  /** Folder holding one folder per part, each with a VERSION file; null until the parts share one repository (T138). */
  partsRoot?: string | null;
  eventsVersionFile?: string;
};

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function tokenOk(given: string | null, token: string | null): boolean {
  if (!token || !given) return false;
  const a = Buffer.from(given), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createReadService(o: ReadServiceOptions) {
  const now = o.now ?? (() => Date.now());
  return {
    handle(req: Request): Response {
      const url = new URL(req.url);
      if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
      const host = (req.headers.get("host") ?? "").replace(/:\d+$/, "");
      if (!LOOPBACK.has(host)) return json({ error: "host not allowed" }, 403);
      const bearer = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
      if (!tokenOk(bearer, o.token) && !(o.readOnlyTokens ?? []).some((t) => t.length >= 16 && tokenOk(bearer, t))) return json({ error: "unauthorized" }, 401);
      if (url.searchParams.has("token")) return json({ error: "a token in the address is refused; use the request header" }, 400);
      const q = url.pathname.replace(/^\/read\//, "");
      if (!url.pathname.startsWith("/read/") || !(READ_QUESTIONS as readonly string[]).includes(q)) return json({ error: "unknown question" }, 404);
      const base = { interface_version: READ_INTERFACE_VERSION, question: q, answered_at: new Date(now()).toISOString() };
      if (q === "versions") return json({ ...base, parts: partVersions({ root: o.partsRoot ?? null, eventsFile: o.eventsVersionFile }) });
      let store: EventStore;
      try { store = o.store(); } catch (e) {
        const reason = `store could not be read: ${(e as Error).message.slice(0, 120)}`;
        if (q === "aggregate") return json({ ...base, state: "unavailable", reason, ...aggregateUnavailable({ nowMs: now(), staleSeconds: () => 300 }, reason) });
        return json({ ...base, state: "unavailable", reason, readings: [] });
      }
      const ctx: Ctx = { nowMs: now(), staleSeconds: o.staleSeconds ?? (() => 300), retention: o.retention, expectedPairs: o.expectedPairs, aggregateFreshSeconds: o.aggregateFreshSeconds };
      try {
        const s = url.searchParams.get("session") ?? "";
        switch (q) {
          case "session": return json({ ...base, ...sessionAnswer(store, s, ctx) });
          case "agent-figures": return json({ ...base, ...agentFiguresAnswer(store, s, ctx) });
          case "utilization": return json({ ...base, ...utilizationAnswer(store, ctx) });
          case "outcomes": return json({ ...base, ...outcomesAnswer(store, ctx) });
          case "stalled": return json({ ...base, ...stalledAnswer(store) });
          case "tool-calls": return json({ ...base, ...toolReport(store, { session: s || undefined, from: url.searchParams.get("from") ?? undefined, to: url.searchParams.get("to") ?? undefined }) });
          case "aggregate": return json({ ...base, ...aggregateAnswer(store, ctx) });
          case "skill-events": return json({ ...base, ...skillEventsAnswer(store, url.searchParams.get("skill") ?? undefined) });
          case "alerts": return json({ ...base, ...alertsAnswer(store) });
          case "coverage": return json({ ...base, ...coverageAnswer(store, ctx) });
          default: return json({ ...base, ...callsAnswer(store, { session: s || undefined, task: url.searchParams.get("task") ?? undefined, attempt: url.searchParams.get("attempt") ?? undefined }, ctx) });
        }
      } catch (e) {
        return json({ ...base, state: "unavailable", reason: `store could not be read: ${(e as Error).message.slice(0, 120)}`, readings: [] });
      }
    },
  };
}
