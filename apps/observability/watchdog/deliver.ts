/**
 * Hands alerts to Living Documents (REQ-131, contracts/alerts-to-living-documents.md). An alert moves from
 * `pending` to `delivered` (with a time) or `not_delivered`. A not-delivered alert stays in the alerts
 * answer and is tried again on the next pass; it is never dropped.
 */
import type { EventStore } from "../db.js";

export async function deliverAlerts(store: EventStore, address: string | null, now: () => string = () => new Date().toISOString()): Promise<{ delivered: number; failed: number }> {
  let delivered = 0, failed = 0;
  for (const a of store.alerts().filter((x) => x.delivery_state !== "delivered")) {
    let ok = false;
    if (address) {
      try {
        const res = await fetch(address, {
          method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(5000),
          body: JSON.stringify({ kind: "risk", alert_id: a.alert_id, rule: a.rule, subject: a.subject, raised_at: a.raised_at }),
        });
        ok = res.ok;
      } catch { ok = false; }
    }
    if (ok) { store.setAlertDelivery(a.alert_id, "delivered", now()); delivered++; }
    else { if (a.delivery_state !== "not_delivered") store.setAlertDelivery(a.alert_id, "not_delivered", null); failed++; }
  }
  return { delivered, failed };
}
