/**
 * The placeholder identity of this machine (research.md, plan proposal two). Generated once, kept in
 * owner-only local state, never the host name. A settings value wins when it is a plain identifier
 * that is not the host name.
 */
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { atomicWriteOwnerOnly, ensureOwnerDir, readOwnerFile, withLock } from "./safe-fs";
import { defaultProducerState } from "./producer-state";

const PLAIN = /^[A-Za-z0-9._-]{1,64}$/;

function stateDir(dir?: string): string {
  return dir ?? defaultProducerState().dir;
}

export function machineId(opts: { dir?: string; setting?: string | null } = {}): string {
  const host = hostname().toLowerCase();
  const usable = (s: string) => PLAIN.test(s) && s.toLowerCase() !== host && !(host.length >= 3 && s.toLowerCase().includes(host));
  if (opts.setting && usable(opts.setting)) return opts.setting;
  const dir = stateDir(opts.dir);
  ensureOwnerDir(dir);
  const file = join(dir, "machine-id");
  return withLock(dir, () => {
    const have = readOwnerFile(file);
    if (have !== null) {
      const id = have.trim();
      if (!PLAIN.test(id)) throw new Error("machine identity file is damaged");
      return id;
    }
    let id = `machine-${randomBytes(6).toString("hex")}`;
    while (!usable(id)) id = `machine-${randomBytes(6).toString("hex")}`;
    atomicWriteOwnerOnly(file, id + "\n");
    return id;
  });
}

const remembered = new Map<string, string>();

/**
 * The identity for an event; when the state cannot be read the value is the plain word `unavailable`. An identity that was read is
 * kept in memory for the state folder and setting it came from, so an emit does not lock and read the file each time; the word
 * `unavailable` is never kept, so the next call tries the file again.
 */
export function machineIdOrUnavailable(): string {
  const setting = process.env.OBS_MACHINE_ID || null;
  let key: string;
  try { key = `${stateDir()}\u0000${setting ?? ""}`; } catch { return "unavailable"; }
  const have = remembered.get(key);
  if (have !== undefined) return have;
  try { const id = machineId({ setting }); remembered.set(key, id); return id; } catch { return "unavailable"; }
}
