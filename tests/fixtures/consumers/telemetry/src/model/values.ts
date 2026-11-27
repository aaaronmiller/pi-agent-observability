// The value lists of data-model.md, Value lists, in one place. Each value has
// one spelling. The `delivery` list is not built (send shape ruled out
// 2026-11-27, K).
export const LISTS = {
  state: ["observed", "estimated", "stale", "unavailable", "conflicting"],
  presence: ["present", "absent", "unknown"],
  source_read: ["read", "unavailable", "refused"],
  completeness: ["complete", "incomplete", "conflicting"],
  coverage_result: ["pass", "fail"],
  fail_reason: ["left_out", "not_exercised", "not_observable"],
  job_change: ["run_state", "health_state", "unrecognised"],
  standing: ["operator_set", "from_record", "estimate", "provisional"],
  handoff_state: ["pending", "accepted", "ignored", "refused"],
} as const;

export type ListName = keyof typeof LISTS;
export type State = (typeof LISTS.state)[number];
export type Presence = (typeof LISTS.presence)[number];
export type SourceRead = (typeof LISTS.source_read)[number];
export type Completeness = (typeof LISTS.completeness)[number];
export type CoverageResult = (typeof LISTS.coverage_result)[number];
export type FailReason = (typeof LISTS.fail_reason)[number];
export type JobChange = (typeof LISTS.job_change)[number];
export type Standing = (typeof LISTS.standing)[number];
export type HandoffState = (typeof LISTS.handoff_state)[number];

export function accepts(list: ListName, value: unknown): boolean {
  return typeof value === "string" && (LISTS[list] as readonly string[]).includes(value);
}

export function assertValue(list: ListName, value: unknown): void {
  if (!accepts(list, value)) {
    throw new Error(`not a value of the ${list} list: ${typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : typeof value}`);
  }
}
