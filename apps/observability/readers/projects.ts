/**
 * Inputs from other projects that the alert rules read (contracts/intake-from-projects.md,
 * contracts/harness-receipts.md). Both edges are proposals the other records have not accepted (H-15),
 * so each is read through a small interface. A feed that is not published throws; the rules then raise
 * nothing from it and the input reads unavailable.
 */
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
