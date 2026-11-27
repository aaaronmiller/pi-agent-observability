/**
 * Call rows: one model call, joined from the harness and the gateway on the gateway's call identity
 * (REQ-004, REQ-005). Every value is a Reading carrying its source and read time. A harness-only call
 * gets a local identity. When the two sources disagree about model or effort, the row is rebuilt from
 * the gateway record (stack constitution principle VII).
 */
import type { EventStore, StoredEvent } from "../db.js";
import { makeReading, unavailableReading, type Reading } from "../../../shared/reading.js";

export type CallSources = "gateway" | "harness" | "both";
export type CallRow = {
  call_id: string; call_sources: CallSources; session_id: string | null; task_id: string | null; attempt_id: string | null;
  requested_model: Reading; requested_effort: Reading; served_model: Reading; served_effort: Reading;
  provider: Reading; status: Reading; latency: Reading; tokens: Reading; cost: Reading;
  rebuilt_from_gateway: boolean; read_at: string;
};

const rd = (call: string, measure: string, value: unknown, source: string, at: string): Reading =>
  value === undefined || value === null || value === ""
    ? unavailableReading(call, measure, source, at)
    : makeReading({ subject: call, measure, value: value as any, state: "observed", source, observed_at: at });

const PICKS = ["requested_model", "requested_effort", "served_model", "served_effort"] as const;

export function localCallId(e: StoredEvent): string { return `local:${e.producer_id}:${e.producer_epoch}:${e.seq}`; }

export function callRows(store: EventStore, now: () => string = () => new Date().toISOString()): CallRow[] {
  const at = now();
  const all = store.allEvents();
  const gateway = new Map<string, StoredEvent>();
  for (const e of all) if (e.name === "gateway.call") gateway.set(String((e.payload as any).call_id), e);
  const harness = new Map<string, StoredEvent>();
  for (const e of all) if (e.name === "model.call") harness.set(String((e.payload as any).call_id ?? localCallId(e)), e);

  const ids = [...new Set([...gateway.keys(), ...harness.keys()])];
  return ids.map((id) => {
    const g = gateway.get(id), h = harness.get(id);
    const gp: any = g?.payload ?? {}, hp: any = h?.payload ?? {};
    const either = g ?? h!;
    const row: any = {
      call_id: id, call_sources: g && h ? "both" : g ? "gateway" : "harness",
      session_id: h?.session_id ?? g?.session_id ?? null, task_id: h?.task_id ?? g?.task_id ?? null, attempt_id: hp.attempt_id ?? gp.attempt_id ?? null,
      rebuilt_from_gateway: false, read_at: at,
    };
    for (const k of PICKS) {
      const fromG = gp[k], fromH = hp[k];
      if (g && fromG !== undefined && (fromH === undefined || fromH !== fromG)) {
        if (fromH !== undefined) row.rebuilt_from_gateway = true;
        row[k] = rd(id, k, fromG, g.source, g.occurred_at);
      } else if (h) row[k] = rd(id, k, fromH, h.source, h.occurred_at);
      else row[k] = rd(id, k, undefined, either.source, either.occurred_at);
    }
    const src = g ?? h!;
    const tokens = gp.tokens ? (gp.tokens.input ?? 0) + (gp.tokens.output ?? 0) : hp.usage?.total_tokens ?? null;
    row.provider = rd(id, "provider", gp.provider ?? hp.provider, src.source, src.occurred_at);
    row.status = rd(id, "status", gp.status ?? hp.stop_reason, src.source, src.occurred_at);
    row.latency = rd(id, "latency", gp.latency_ms ?? hp.latency_ms, src.source, src.occurred_at);
    row.tokens = rd(id, "tokens", tokens, src.source, src.occurred_at);
    row.cost = rd(id, "cost", gp.cost ?? hp.usage?.cost_total, src.source, src.occurred_at);
    return row as CallRow;
  });
}

export type JoinState = "joined" | "missing" | "ambiguous" | "conflicting";
export type Receipt = {
  attempt_id: string; task_id: string | null; machine_id: string; harness: string; model?: string;
  route_index: number; retry_index: number; call_id: string; pool?: string; role_version?: string;
};
export type AttemptJoin = {
  attempt_id: string; route_index: number; retry_index: number; task_id: string | null; role_version: Reading;
  machine_id: string; harness: string; pool: Reading; join_state: JoinState; evidence: string; call_id: string;
};

const PROPOSAL = "the harness receipt fields pool and role version are a proposal not yet in the Harness record (H-4)";
const field = (subject: string, measure: string, v: string | undefined, at: string): Reading =>
  v ? makeReading({ subject, measure, value: v, state: "observed", source: "harness-receipt", observed_at: at })
    : { ...unavailableReading(subject, measure, "harness-receipt", at), reason: PROPOSAL };

/** One record per call: a second route or a retry within one attempt stays distinct (REQ-168). */
export function attemptJoins(receipts: Receipt[], now: () => string = () => new Date().toISOString()): AttemptJoin[] {
  const at = now();
  const byCall = new Map<string, Receipt[]>();
  for (const r of receipts) byCall.set(r.call_id, [...(byCall.get(r.call_id) ?? []), r]);
  return [...byCall.values()].map((rs) => {
    const first = rs[0];
    const tasks = [...new Set(rs.map((r) => r.task_id).filter((t): t is string => !!t))];
    const state: JoinState = tasks.length > 1 ? "ambiguous" : tasks.length === 0 ? "missing" : "joined";
    const evidence = state === "ambiguous" ? `candidate tasks: ${tasks.join(", ")}` : state === "missing" ? `receipt ${first.attempt_id} has no task_id` : `task_id ${tasks[0]} from receipt ${first.attempt_id}`;
    return {
      attempt_id: first.attempt_id, route_index: first.route_index, retry_index: first.retry_index, task_id: state === "joined" ? tasks[0] : null,
      role_version: field(first.call_id, "role_version", first.role_version, at), machine_id: first.machine_id, harness: first.harness,
      pool: field(first.call_id, "pool", first.pool, at), join_state: state, evidence, call_id: first.call_id,
    };
  });
}

/** Puts the attempt and task of each join on the call row it names. */
export function attachAttempts(rows: CallRow[], joins: AttemptJoin[]): CallRow[] {
  const by = new Map(joins.map((j) => [j.call_id, j]));
  return rows.map((r) => {
    const j = by.get(r.call_id);
    return j ? { ...r, attempt_id: j.attempt_id, task_id: j.task_id ?? r.task_id } : r;
  });
}
