/**
 * Owner-only local state helpers: folders at mode 0700, files at mode 0600, atomic replacement,
 * and a refusal to follow a link anywhere on the way. Used by every module that keeps local state.
 */
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

export function ensureOwnerDir(dir: string): void {
  let st = null as ReturnType<typeof lstatSync> | null;
  try { st = lstatSync(dir); } catch { st = null; }
  if (st) {
    if (st.isSymbolicLink()) throw new Error("state folder is a link");
    if (!st.isDirectory()) throw new Error("state folder is not a folder");
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error("state folder is not owned by this user");
    if ((st.mode & 0o077) !== 0) throw new Error("state folder is not owner-only");
    return;
  }
  const parent = dirname(dir);
  if (parent !== dir) {
    try { if (lstatSync(parent).isSymbolicLink()) throw new Error("state folder parent is a link"); } catch (e) {
      if ((e as Error).message.includes("link")) throw e;
      mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
  }
  mkdirSync(dir, { mode: 0o700 });
}

/** Read a file the owner wrote; refuse a link. Returns null when the file does not exist. */
export function readOwnerFile(path: string): string | null {
  let st;
  try { st = lstatSync(path); } catch { return null; }
  if (st.isSymbolicLink()) throw new Error("state file is a link");
  if (!st.isFile()) throw new Error("state file is not a regular file");
  if ((st.mode & 0o077) !== 0) throw new Error("state file is not owner-only");
  return readFileSync(path, "utf8");
}

/** Write to a new file at mode 0600 then rename over the target; refuse when the target is a link. */
export function atomicWriteOwnerOnly(path: string, data: string): void {
  try { if (lstatSync(path).isSymbolicLink()) throw new Error("state file is a link"); } catch (e) {
    if ((e as Error).message.includes("link")) throw e;
  }
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
}

/** A short exclusive lock on a folder, for processes that run side by side. */
export function withLock<T>(dir: string, f: () => T, waitMs = 3000): T {
  const lock = join(dir, ".lock");
  const until = Date.now() + waitMs;
  for (;;) {
    try { mkdirSync(lock, { mode: 0o700 }); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 10_000) { rmdirSync(lock); continue; } } catch { continue; }
      if (Date.now() > until) throw new Error("state lock busy");
      Bun.sleepSync(5);
    }
  }
  try { return f(); } finally { try { rmdirSync(lock); } catch { /* already gone */ } }
}
