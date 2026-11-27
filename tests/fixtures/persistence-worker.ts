import { openEventStore } from "../../apps/observability/db";
import { ENVELOPE_VERSION } from "../../shared/envelope";
const s = openEventStore(process.argv[2]);
for (let i = 1; i <= 50; i++) {
  s.insert({ envelope_version: ENVELOPE_VERSION, producer_id: "p", producer_epoch: 1, seq: i, source: "harness-a", machine_id: "machine-a", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "heartbeat", payload: {}, rebuilt: false }, "2026-11-27T10:00:00.000Z");
}
process.stdout.write("stored\n");
setInterval(() => {}, 1000);
