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

/**
 * Collects what a server started with OBS_DEBUG_STREAM=1 writes to its stderr. Returns a function that gives the text so far.
 * The stream-close lines carry the server's own timestamp, so a test can measure from the moment the server decided to close
 * a stream, not from the moment the test stopped feeding it.
 */
export function collectStderr(proc: { stderr: unknown }): () => string {
  let text = "";
  const s = proc.stderr as ReadableStream<Uint8Array> | undefined;
  if (s) (async () => { const dec = new TextDecoder(); try { for await (const c of s) text += dec.decode(c); } catch { /* the process ended */ } })();
  return () => text;
}

/** Timestamps (ms since the epoch) of the "close decided" lines found after the given offset into the collected log. */
export function closeTimes(log: string, fromOffset = 0): number[] {
  const out: number[] = [];
  for (const m of log.slice(fromOffset).matchAll(/\[stream-debug (\S+)\] server: sub \d+ close decided/g)) out.push(Date.parse(m[1]));
  return out;
}

/** The per-request idle times (seconds) the server logged setting for closed streams, after the given offset into the log. */
export function idleTimesSet(log: string, fromOffset = 0): number[] {
  return [...log.slice(fromOffset).matchAll(/per-request idle time set to (\d+) s/g)].map((m) => Number(m[1]));
}

/**
 * A throwaway store: the real server (apps/observability/server.ts) on a free loopback port, with a temporary token and every
 * folder under `dir`. Nothing of the machine's own store, token or settings is read. `events()` asks its read interface.
 */
export async function startStore(dir: string, extra: Record<string, string> = {}) {
  const port = freePort();
  const token = `throwaway-${crypto.randomUUID()}`; // made for this run, never a credential
  const url = `http://127.0.0.1:${port}`;
  const env = testEnv(dir, { OBS_PORT: String(port), OBS_HOST: "127.0.0.1", OBS_AUTH_TOKEN: token, OBS_SERVER_URL: url, ...extra });
  const serverFile = new URL("../apps/observability/server.ts", import.meta.url).pathname;
  const start = () => Bun.spawn(["bun", "run", serverFile], { stdout: "ignore", stderr: "ignore", env });
  let proc = start();
  const up = () => until(async () => (await fetch(`${url}/health`)).ok, 30_000);
  await up();
  const auth = { Authorization: `Bearer ${token}` };
  return {
    url, token, env, port,
    /** Stops the server; `restart()` brings it back on the same port with the same data. */
    async stop() { proc.kill(); await proc.exited; },
    async restart() { proc = start(); await up(); },
    async events(query = ""): Promise<any[]> {
      const out: any[] = [];
      const res = await fetch(`${url}/read/events?${query}`, { headers: auth });
      if (!res.ok) throw new Error(`read interface answered ${res.status}`);
      const body: any = await res.json();
      for (const e of body.events ?? []) out.push(e);
      return out;
    },
    /** How many events the store holds, asked of its read interface (the newest one plus the count of older ones). */
    async total(): Promise<number> {
      const res = await fetch(`${url}/read/events?order=newest&limit=1`, { headers: auth });
      if (!res.ok) throw new Error(`read interface answered ${res.status}`);
      const body: any = await res.json();
      return (body.events?.length ?? 0) + (body.older_events ?? 0);
    },
  };
}

/** Waits until the background drainer of a temporary environment has left (its record shows no pid). */
export async function drainerGone(dir: string, ms = 30_000): Promise<void> {
  const { readFileSync } = await import("node:fs");
  await until(async () => JSON.parse(readFileSync(join(dir, "state", "local", "drainer", "state.json"), "utf8").split("\n")[0]).pid === 0, ms);
}
