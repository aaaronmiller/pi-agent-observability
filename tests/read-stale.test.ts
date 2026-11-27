import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { createReadService } from "../apps/observability/read-interface/service";
import { staleSecondsFrom } from "../apps/observability/read-interface/answers";
import { ENVELOPE_VERSION } from "../shared/envelope";

const secrets = JSON.parse(await Bun.file(join(import.meta.dir, "fixtures/secrets.json")).text());
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const T0 = Date.parse("2026-11-27T10:00:00.000Z");

function ask(source: string, list: any[], afterSeconds: number) {
  const d = mkdtempSync(join(tmpdir(), "obs-st-")); roots.push(d);
  const s = openEventStore(join(d, "state", "events.sqlite"));
  ingestBatch(s, [{ envelope_version: ENVELOPE_VERSION, producer_id: "producer-a", producer_epoch: 1, seq: 1, source, machine_id: "machine-a", occurred_at: "2026-11-27T10:00:00.000Z", kind: "discovery", name: "session.start", payload: { model: "model-a" }, session_id: "session-1" }], { now: () => "2026-11-27T10:00:01.000Z" });
  const svc = createReadService({ store: () => s, token: secrets.token, now: () => T0 + afterSeconds * 1000, staleSeconds: staleSecondsFrom(list) });
  return svc.handle(new Request("http://127.0.0.1/read/session?session=session-1", { headers: { Authorization: `Bearer ${secrets.token}`, Host: "127.0.0.1" } })).json() as Promise<any>;
}
const model = (j: any) => j.readings.find((r: any) => r.measure === "model");

describe("stale answers", () => {
  const minute = [{ source: "harness-a", interval_seconds: 60 }];
  test("a source reporting each minute is current within two minutes and stale after, with its last known value and time", async () => {
    expect(model(await ask("harness-a", minute, 100)).state).toBe("observed");
    const r = model(await ask("harness-a", minute, 121));
    expect(r.state).toBe("stale");
    expect(r.last_known_value).toBe("model-a");
    expect(r.last_known_at).toBe("2026-11-27T10:00:00.000Z");
  });
  test("a source with no stated interval is stale after five minutes and not before", async () => {
    expect(model(await ask("harness-b", minute, 299)).state).toBe("observed");
    expect(model(await ask("harness-b", minute, 301)).state).toBe("stale");
  });
});
