#!/usr/bin/env bun
/**
 * Background drainer for the capture buffer. A hook adapter starts it detached (shared/drainer.ts) so the hook itself never
 * waits for the store. It sends the waiting events in batches, keeps going while new ones arrive, and leaves when the buffer has
 * been empty for a while, or when the store fails or refuses three sends in a row (then hooks leave it alone for a cool-down).
 *
 * Environment (the same OBS_* settings the hook adapters read):
 *   OBS_SERVER_URL, OBS_AUTH_TOKEN, OBS_POOL     which store, which credential, which buffer (default pool claude-code)
 *   OBS_DRAIN_LINGER_MS     how long an empty buffer is watched before leaving (default 15000)
 *   OBS_DRAIN_MAX_MS        the longest one drainer runs (default 600000)
 *   OBS_DRAIN_COOLDOWN_MS   quiet time after failed sends (default 60000)
 *   OBS_DRAIN_REQUEST_MS    the longest one batch request may take (default 30000)
 *
 * Only events the store says it took leave the buffer (judgeAnswer in shared/obs-client.ts); a store that cannot take them
 * leaves the whole backlog in place. Exit status is always 0 and nothing is printed to a terminal (the hook has none).
 */
import { ObsClient } from "./shared/obs-client.ts";
import { defaultProducerState } from "./shared/producer-state.ts";
import { beat, claimDrainer, release } from "./shared/drainer.ts";

const num = (v: string | undefined, d: number) => (Number(v) > 0 ? Number(v) : d);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runDrainer(): Promise<"drained" | "failed" | "busy" | "timed-out"> {
  const stateDir = defaultProducerState().dir;
  if (!claimDrainer(stateDir)) return "busy";
  const linger = num(process.env.OBS_DRAIN_LINGER_MS, 15_000);
  const maxMs = num(process.env.OBS_DRAIN_MAX_MS, 600_000);
  const cooldown = num(process.env.OBS_DRAIN_COOLDOWN_MS, 60_000);
  const requestMs = num(process.env.OBS_DRAIN_REQUEST_MS, 30_000);
  const client = new ObsClient({ session_id: "drainer", cwd: "/", pool: process.env.OBS_POOL || "claude-code", tags: [] });
  const started = Date.now();
  let idleSince = 0;
  let failures = 0;
  try {
    for (;;) {
      beat(stateDir);
      if (Date.now() - started > maxMs) { release(stateDir, 0); return "timed-out"; }
      const r = await client.step(requestMs);
      if (r === "ok") { failures = 0; idleSince = 0; continue; }
      if (r === "empty") {
        if (!idleSince) idleSince = Date.now();
        if (Date.now() - idleSince >= linger) { release(stateDir, 0); return "drained"; }
        await sleep(400);
        continue;
      }
      idleSince = 0;
      if (++failures >= 3) { release(stateDir, cooldown); return "failed"; }
      await sleep(Math.min(250 * 2 ** failures, 2000));
    }
  } catch (err) {
    release(stateDir, cooldown);
    throw err;
  }
}

if (import.meta.main) {
  runDrainer()
    .catch((err) => console.error(`[obs-drain] ${(err as Error)?.message ?? err}`))
    .finally(() => process.exit(0));
}
