/** The alert rules (REQ-014, REQ-084, REQ-145). Each rule is added with its test. */
import type { EventStore } from "../db.js";
import type { Rule } from "./runner.js";
import { tryRead, type ProjectsFeeds } from "../readers/projects.js";

export type RuleSettings = { alertTimeSeconds: number };

const DEFAULT_HEARTBEAT_SECONDS = 60;

/**
 * `agent_silent`: a headless session sent no event for its heartbeat interval plus half the alert time.
 * `agent_failed`: a headless session ended with outcome `failed`.
 * A session whose class is not `headless` (operator, or not declared) is never reported (H-20).
 */
export function agentRules(o: RuleSettings): Rule[] {
  const sessions = (store: EventStore) => store.db.query(
    `SELECT s.session_id AS sid, s.payload_json AS start_payload,
            (SELECT MAX(occurred_at) FROM events e WHERE e.session_id = s.session_id) AS last_at,
            (SELECT payload_json FROM events e WHERE e.session_id = s.session_id AND e.name = 'session.end' ORDER BY occurred_at DESC LIMIT 1) AS end_payload
       FROM events s WHERE s.name = 'session.start' AND s.session_id IS NOT NULL`,
  ).all() as { sid: string; start_payload: string; last_at: string; end_payload: string | null }[];

  const headless = (r: { start_payload: string }) => {
    try { return JSON.parse(r.start_payload).session_class === "headless"; } catch { return false; }
  };
  return [
    {
      name: "agent_silent",
      evaluate: (store, nowMs) => sessions(store).filter((r) => {
        if (!headless(r) || r.end_payload !== null) return false;
        let hb = DEFAULT_HEARTBEAT_SECONDS;
        try { const v = JSON.parse(r.start_payload).heartbeat_interval_seconds; if (Number.isFinite(v) && v > 0) hb = v; } catch { /* default */ }
        return nowMs - Date.parse(r.last_at) >= (hb + o.alertTimeSeconds / 2) * 1000;
      }).map((r) => ({ subject: r.sid })),
    },
    {
      name: "agent_failed",
      evaluate: (store) => sessions(store).filter((r) => {
        if (!headless(r) || r.end_payload === null) return false;
        try { return JSON.parse(r.end_payload).outcome === "failed"; } catch { return false; }
      }).map((r) => ({ subject: r.sid })),
    },
  ];
}

/**
 * `source_silent`: a source with a stated reporting rhythm in the source list sent nothing for its
 * interval plus half the alert time. A source with no stated rhythm raises nothing: its silence is
 * unknown, not a fault (stack constitution IV). The subject names the source and its machine.
 */
export function sourceRules(o: RuleSettings & { sourceList: { source: string; interval_seconds?: number }[] }): Rule[] {
  const rhythm = new Map(o.sourceList.filter((x) => typeof x.interval_seconds === "number" && x.interval_seconds > 0).map((x) => [x.source, x.interval_seconds as number]));
  return [{
    name: "source_silent",
    evaluate: (store, nowMs) => {
      const rows = store.db.query("SELECT source, machine_id, MAX(received_at) AS last_at FROM events WHERE source <> 'events-intake' GROUP BY source, machine_id").all() as any[];
      return rows.filter((r) => rhythm.has(r.source) && nowMs - Date.parse(r.last_at) >= (rhythm.get(r.source)! + o.alertTimeSeconds / 2) * 1000)
        .map((r) => ({ subject: `${r.source}@${r.machine_id}` }));
    },
  }];
}

export const allRules = (alertTimeSeconds = 120, sourceList: { source: string; interval_seconds?: number }[] = [], work?: WorkRuleSettings, edge?: { feeds: ProjectsFeeds; staleAgeSeconds: number }): Rule[] =>
  [...agentRules({ alertTimeSeconds }), ...sourceRules({ alertTimeSeconds, sourceList }), ...(work ? workRules(work) : []), ...(edge ? edgeRules(edge.feeds, { staleAgeSeconds: edge.staleAgeSeconds }) : [])];

export type WorkRuleSettings = {
  toolFailureRepeat: { count: number; within_seconds: number };
  providerErrorBurst: { count: number; within_seconds: number };
  contextSharePercent: number;
};

type Row = { session_id: string | null; occurred_at: string; payload_json: string };
const pj = (r: Row): any => { try { return JSON.parse(r.payload_json); } catch { return {}; } };

/**
 * `tool_failing`: the same tool failed `count` times in a row in one session, all within the window.
 * `provider_error_burst`: `count` errors from one provider inside the window ending now.
 * `context_high`: a session's newest context reading is above the share and no compaction came after it.
 * Each subject names the session (and the tool or provider), so one condition raises one alert.
 */
export function workRules(o: WorkRuleSettings): Rule[] {
  return [
    {
      name: "tool_failing",
      evaluate: (store) => {
        const rows = store.db.query("SELECT session_id, occurred_at, payload_json FROM events WHERE name = 'tool.end' AND session_id IS NOT NULL ORDER BY occurred_at").all() as Row[];
        const by = new Map<string, Row[]>();
        // Only the newest `count` rows of each session and tool are kept: a list rebuilt per row grows with the square of the history.
        for (const r of rows) {
          const k = `${r.session_id}\u0000${pj(r).tool_name}`;
          const q = by.get(k);
          if (!q) by.set(k, [r]);
          else { q.push(r); if (q.length > o.toolFailureRepeat.count) q.shift(); }
        }
        const out: { subject: string }[] = [];
        for (const [k, rs] of by) {
          const tail = rs.slice(-o.toolFailureRepeat.count);
          if (tail.length < o.toolFailureRepeat.count || !tail.every((r) => pj(r).tool_outcome === "failed")) continue;
          if (Date.parse(tail[tail.length - 1].occurred_at) - Date.parse(tail[0].occurred_at) > o.toolFailureRepeat.within_seconds * 1000) continue;
          const [sid, tool] = k.split("\u0000");
          out.push({ subject: `${sid}:${tool}` });
        }
        return out;
      },
    },
    {
      name: "provider_error_burst",
      evaluate: (store, nowMs) => {
        const rows = store.db.query("SELECT session_id, occurred_at, payload_json FROM events WHERE name = 'model.call'").all() as Row[];
        const counts = new Map<string, number>();
        for (const r of rows) {
          const p = pj(r);
          if (p.status !== "error" || typeof p.provider !== "string") continue;
          if (nowMs - Date.parse(r.occurred_at) <= o.providerErrorBurst.within_seconds * 1000) counts.set(p.provider, (counts.get(p.provider) ?? 0) + 1);
        }
        return [...counts].filter(([, n]) => n >= o.providerErrorBurst.count).map(([p]) => ({ subject: p }));
      },
    },
    {
      name: "context_high",
      evaluate: (store) => {
        const rows = store.db.query("SELECT session_id, name, occurred_at, payload_json FROM events WHERE session_id IS NOT NULL AND (name = 'context.compaction' OR payload_json LIKE '%context_share%') ORDER BY occurred_at").all() as (Row & { name: string })[];
        const state = new Map<string, { share: number; at: string } | null>();
        for (const r of rows) {
          if (r.name === "context.compaction") { state.set(r.session_id!, null); continue; }
          const s = pj(r).context_share;
          if (typeof s === "number") state.set(r.session_id!, { share: s, at: r.occurred_at });
        }
        return [...state].filter(([, v]) => v && v.share > o.contextSharePercent).map(([sid]) => ({ subject: sid }));
      },
    },
  ];
}

/**
 * `budget_below_reserve` and `work_parked_or_uncertain`, from the feeds of other projects (REQ-145).
 * A budget reading older than the stale age gives an alert that says it is stale. An unpublished feed
 * raises nothing.
 */
export function edgeRules(feeds: ProjectsFeeds, o: { staleAgeSeconds: number }): Rule[] {
  return [
    {
      name: "budget_below_reserve",
      evaluate: (_store, nowMs) => {
        const r = tryRead(feeds.budgets);
        if (!r.ok) return [];
        return r.rows.flatMap((b) => {
          if (nowMs - Date.parse(b.read_at) > o.staleAgeSeconds * 1000) return [{ subject: `${b.task_id} (reading is stale)` }];
          return b.left < b.reserve ? [{ subject: b.task_id }] : [];
        });
      },
    },
    {
      name: "work_parked_or_uncertain",
      evaluate: () => {
        const r = tryRead(feeds.tasks);
        return r.ok ? r.rows.filter((t) => t.state === "parked" || t.state === "outcome_uncertain").map((t) => ({ subject: t.task_id })) : [];
      },
    },
  ];
}
