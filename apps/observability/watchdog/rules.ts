/** The alert rules (REQ-014, REQ-084, REQ-145). Each rule is added with its test. */
import type { EventStore } from "../db.js";
import type { Rule } from "./runner.js";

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

export const allRules = (alertTimeSeconds = 120): Rule[] => [...agentRules({ alertTimeSeconds })];
