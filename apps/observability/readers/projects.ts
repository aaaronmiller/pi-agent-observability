/**
 * Inputs from other projects that the alert rules read (contracts/intake-from-projects.md,
 * contracts/harness-receipts.md). Both edges are proposals the other records have not accepted (H-15),
 * so each is read through a small interface. A feed that is not published throws; the rules then raise
 * nothing from it and the input reads unavailable.
 */
import type { EventStore } from "../db.js";
import { recordOwnEvent } from "../intake.js";
import { ENVELOPE_VERSION } from "../../../shared/envelope.js";

export type BudgetReading = { task_id: string; left: number; reserve: number; read_at: string };
export type TaskEntry = { task_id: string; state: "running" | "parked" | "outcome_uncertain" | "done" | "failed"; set_at: string };
export type ProjectsFeeds = { budgets(): BudgetReading[]; tasks(): TaskEntry[] };

/** The feeds a build starts with: nothing is published, so every input reads unavailable. */
export const noFeeds: ProjectsFeeds = {
  budgets: () => { throw new Error("budget feed not published (H-15)"); },
  tasks: () => { throw new Error("task store feed not published (H-15)"); },
};

export function tryRead<T>(f: () => T[]): { ok: true; rows: T[] } | { ok: false; reason: string } {
  try { return { ok: true, rows: f() }; } catch (e) { return { ok: false, reason: (e as Error).message }; }
}

// ── Recovery (contracts/intake-from-projects.md, Recovery row; agreed) ─────────────────────────────

export type RecoveryRecord = { id: string; kind: "recovery" | "restart"; at: string; machine_id: string; detail?: string };
export type RecoverySource = { id: string; read(): RecoveryRecord[] };

/** Recovery records and restarts become `recovery` events at their own times. A feed that cannot be read records a gap with its reason. */
export function readRecovery(store: EventStore, src: RecoverySource, now: () => string = () => new Date().toISOString()): { stored: number; unavailable: boolean } {
  let rows: RecoveryRecord[];
  try { rows = src.read(); } catch (err) {
    recordOwnEvent(store, "gap.found", "risk", { source: src.id, reason: (err as Error).message.slice(0, 200) }, now());
    return { stored: 0, unavailable: true };
  }
  const mine = store.allEvents().filter((e) => e.source === src.id);
  const seen = new Set(mine.map((e) => String((e.payload as any).record_id)));
  let seq = mine.reduce((m, e) => Math.max(m, e.seq), 0);
  let stored = 0;
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    const res = store.insert({
      envelope_version: ENVELOPE_VERSION, producer_id: `reader-${src.id}`, producer_epoch: 1, seq: ++seq, source: src.id,
      machine_id: r.machine_id, occurred_at: r.at, kind: "recovery", name: r.kind === "restart" ? "recovery.restart" : "recovery.record",
      payload: { record_id: r.id, detail: r.detail ?? null }, rebuilt: false,
    }, now());
    if (res !== "ignored") stored++;
  }
  return { stored, unavailable: false };
}
