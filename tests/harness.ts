// The one helper that gives a test (or a process a test starts) a whole temporary environment:
// home, config, data, state and cache folders, the event store, the legacy store, the projects snapshot,
// the local state folder all sit under one folder, and OBS_TEST_GUARD names it so the
// store modules refuse any path outside it.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export function testEnv(dir: string, extra: Record<string, string> = {}): Record<string, string> {
  for (const sub of ["home", "config", "data", "state", "cache", "tmp"]) mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 });
  return {
    PATH: process.env.PATH ?? "",
    HOME: join(dir, "home"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CACHE_HOME: join(dir, "cache"),
    TMPDIR: join(dir, "tmp"),
    OBS_LOCAL_STATE: join(dir, "state", "local"),
    OBS_EVENT_STORE: join(dir, "state", "events.sqlite"),
    OBS_DB_PATH: join(dir, "state", "legacy", "obs.db"),
    OBS_PROJECTS_PATH: join(dir, "state", "legacy", "projects.json"),
    OBS_TEST_GUARD: dir,
    ...extra,
  };
}

/** A port nothing is listening on right now, chosen by the system. */
export function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const p = s.port as number;
  s.stop(true);
  return p;
}

export async function until(f: () => Promise<boolean>, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await f()) return; } catch { /* not up yet */ } await Bun.sleep(100); }
  throw new Error("timed out");
}
