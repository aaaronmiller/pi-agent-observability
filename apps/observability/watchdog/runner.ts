/**
 * The watchdog runner: evaluates registered rules over the store on a clock, inside the events
 * process (no new always-running process). A firing rule writes one Alert row (`pending`) and one
 * `risk` event; a rule that keeps firing for one subject keeps one open alert.
 */
import type { EventStore } from "../db.js";
import { recordOwnEvent } from "../intake.js";

export type Firing = { subject: string };
export type Rule = { name: string; evaluate: (store: EventStore, nowMs: number) => Firing[] };

export class WatchdogRunner {
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private store: EventStore, private rules: Rule[], private clock: () => number = () => Date.now()) {}

  get running(): boolean { return this.timer !== null; }

  tick(): void {
    const nowMs = this.clock();
    const at = new Date(nowMs).toISOString();
    for (const rule of this.rules) {
      let firing: Firing[];
      try { firing = rule.evaluate(this.store, nowMs); } catch { continue; }
      const live = new Set(firing.map((f) => f.subject));
      for (const open of this.store.openAlertsOfRule(rule.name)) if (!live.has(open.subject)) this.store.closeAlert(open.alert_id, at);
      for (const f of firing) {
        if (this.store.openAlert(rule.name, f.subject)) continue;
        const alert_id = `${rule.name}:${f.subject}:${nowMs}`;
        if (!this.store.insertAlert({ alert_id, rule: rule.name, subject: f.subject, raised_at: at, delivery_state: "pending", delivered_at: null })) continue;
        recordOwnEvent(this.store, "alert.raised", "risk", { alert_id, rule: rule.name, subject: f.subject }, at);
      }
    }
  }

  start(everyMs = 15_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { try { this.tick(); } catch { /* a failed pass is retried on the next tick */ } }, everyMs);
    (this.timer as any).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
