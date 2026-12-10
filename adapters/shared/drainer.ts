/**
 * The background drainer's bookkeeping: who is draining the capture buffer, and when a hook may start one.
 *
 * A hook must never wait for the store (review 4). It appends its event and, only when no drainer is running or cooling down,
 * starts `adapters/drain.ts` detached and returns at once. The drainer sends from the buffer until it is empty and has been idle for
 * a while, so a store behind a tunnel (a round trip of 70 to 150 ms, over the old 30 ms in-hook deadline) still gets every event.
 *
 * One small record in `<state>/drainer/state.json` holds the drainer's pid, its last heartbeat and a cool-down. A hook reads it
 * without a lock (one small read); the drainer claims it under the folder lock so two starts at once leave one drainer.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { ensureOwnerDir, readOwnerFile, withLock, writeOwnerRecord } from "./safe-fs.ts";

type Rec = { pid: number; heartbeat_ms: number; cooldown_until_ms: number };

/** A drainer whose heartbeat is older than this is taken for dead, whatever its pid says. */
export const ALIVE_MS = 90_000;

const dirOf = (stateDir: string) => join(stateDir, "drainer");
const fileOf = (stateDir: string) => join(dirOf(stateDir), "state.json");

function read(stateDir: string): Rec | null {
  try {
    const text = readOwnerFile(fileOf(stateDir), 4096);
    if (!text) return null;
    const r = JSON.parse(text.split("\n")[0]);
    if (!Number.isFinite(r?.pid) || !Number.isFinite(r?.heartbeat_ms) || !Number.isFinite(r?.cooldown_until_ms)) return null;
    return r as Rec;
  } catch { return null; }
}

function write(stateDir: string, r: Rec): void {
  writeOwnerRecord(fileOf(stateDir), JSON.stringify(r));
}

function pidAlive(pid: number): boolean {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

function otherDrainerLive(r: Rec | null, now: number): boolean {
  return !!r && r.pid !== process.pid && pidAlive(r.pid) && now - r.heartbeat_ms < ALIVE_MS;
}

/** Hook side, no lock: false while another drainer lives or a failed drain is cooling down. */
export function drainerNeeded(stateDir: string, now = Date.now()): boolean {
  const r = read(stateDir);
  if (!r) return true;
  if (r.cooldown_until_ms > now) return false;
  return !otherDrainerLive(r, now);
}

/** Hook side: starts the drainer detached and returns. Never throws, never waits. */
export function startDrainer(script: string, stateDir: string): boolean {
  try {
    if (!drainerNeeded(stateDir)) return false;
    const child = spawn(process.execPath, ["run", script], { detached: true, stdio: "ignore", cwd: "/", env: process.env });
    child.on("error", () => { /* a start that fails leaves the events in the buffer for the next hook */ });
    child.unref();
    return true;
  } catch { return false; }
}

/** Drainer side: true when this process now owns the drain. */
export function claimDrainer(stateDir: string, now = Date.now()): boolean {
  try {
    ensureOwnerDir(stateDir);
    ensureOwnerDir(dirOf(stateDir));
    return withLock(dirOf(stateDir), () => {
      const r = read(stateDir);
      if (r && r.cooldown_until_ms > now) return false;
      if (otherDrainerLive(r, now)) return false;
      write(stateDir, { pid: process.pid, heartbeat_ms: now, cooldown_until_ms: 0 });
      return true;
    });
  } catch { return false; }
}

/** Drainer side: proves the drainer is alive. */
export function beat(stateDir: string, now = Date.now()): void {
  try { const r = read(stateDir); if (r && r.pid === process.pid) write(stateDir, { ...r, heartbeat_ms: now }); } catch { /* a missed beat only risks a second drainer, which backs off */ }
}

/** Drainer side: gives the claim up; a cool-down keeps hooks from starting a drainer against a store that just failed. */
export function release(stateDir: string, cooldownMs: number, now = Date.now()): void {
  try {
    withLock(dirOf(stateDir), () => {
      const r = read(stateDir);
      if (r && r.pid !== process.pid) return; // not ours any more
      write(stateDir, { pid: 0, heartbeat_ms: now, cooldown_until_ms: cooldownMs > 0 ? now + cooldownMs : 0 });
    });
  } catch { /* nothing to give up */ }
}
