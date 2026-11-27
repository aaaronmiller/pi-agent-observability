/**
 * Owner-only local state helpers: folders at mode 0700, files at mode 0600, atomic replacement,
 * and a refusal to follow a link anywhere on the way. Used by every module that keeps local state.
 */
import { closeSync, constants, chmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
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
    let parentIsLink = false;
    try { parentIsLink = lstatSync(parent).isSymbolicLink(); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    if (parentIsLink) throw new Error("state folder parent is a link");
  }
  mkdirSync(dir, { mode: 0o700 });
}

const NOFOLLOW = constants.O_NOFOLLOW;

/** Opens a file for reading with no link followed; null when it does not exist; throws on a link or a file that is not a regular one. */
function openRegularForRead(path: string, what: string): number | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | NOFOLLOW); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "EMLINK") throw new Error(`${what} is a link`);
    throw e;
  }
  const st = fstatSync(fd);
  if (!st.isFile()) { closeSync(fd); throw new Error(`${what} is not a regular file`); }
  return fd;
}

function readAll(fd: number, maxBytes: number): string {
  try {
    const size = fstatSync(fd).size;
    if (size > maxBytes) throw new Error("state file is too large");
    const buf = Buffer.alloc(size);
    let off = 0;
    while (off < size) { const n = readSync(fd, buf, off, size - off, off); if (n <= 0) break; off += n; }
    return buf.subarray(0, off).toString("utf8");
  } finally { closeSync(fd); }
}

/** Read a file the owner wrote; refuse a link and a file others can touch. Returns null when the file does not exist. */
export function readOwnerFile(path: string, maxBytes = 64 * 1024 * 1024): string | null {
  const fd = openRegularForRead(path, "state file");
  if (fd === null) return null;
  if ((fstatSync(fd).mode & 0o077) !== 0) { closeSync(fd); throw new Error("state file is not owner-only"); }
  return readAll(fd, maxBytes);
}

/** Read any regular file with no link followed (for a file another tool wrote). Returns null when it does not exist. */
export function readFileNoFollow(path: string, maxBytes = 1024 * 1024): string | null {
  const fd = openRegularForRead(path, "file");
  return fd === null ? null : readAll(fd, maxBytes);
}

/**
 * Write to a new, exclusively created, randomly named file at mode 0600 (no link followed) then rename over the
 * target. Refuses when the target is a link or not a regular file. A planted link at any guessable name is never touched.
 */
export function atomicWriteOwnerOnly(path: string, data: string): void {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) throw new Error("state file is a link");
    if (!st.isFile()) throw new Error("state file is not a regular file");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const tmp = `${path}.${randomBytes(12).toString("hex")}.tmp`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
}

/** Opens an append-only, owner-only, no-follow file; returns the descriptor after checking it is a regular owner-only file. */
export function openOwnerAppend(path: string): { fd: number; size: number } {
  const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | NOFOLLOW, 0o600);
  const st = fstatSync(fd);
  if (!st.isFile() || (st.mode & 0o077) !== 0) { closeSync(fd); throw new Error("state file is not an owner-only regular file"); }
  return { fd, size: st.size };
}

/** Like ensureOwnerDir, but a folder this user owns that is open to others is closed to them first. A link or a foreign folder is still refused. */
export function tightenOwnerDir(dir: string): void {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) throw new Error("state folder is a link");
    if (st.isDirectory() && (typeof process.getuid !== "function" || st.uid === process.getuid()) && (st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  ensureOwnerDir(dir);
}

export interface LockOptions { staleMs?: number; /** test hook: runs after a lock is judged stale and before it is removed */ beforeBreak?: () => void }

/**
 * Breaks a stale lock so that two processes can never both believe they broke it. Breaking is itself
 * guarded by an exclusive claim folder; the staleness is judged again under the claim, so a fresh lock
 * taken by another process after this one first looked is never removed. Returns true when the caller
 * should try to take the lock again at once.
 */
function breakStale(lock: string, staleMs: number, opts: LockOptions): boolean {
  let stale = false;
  try { stale = Date.now() - statSync(lock).mtimeMs > staleMs; } catch { return true; } // gone meanwhile
  if (!stale) return false;
  const claim = `${lock}.break`;
  try { mkdirSync(claim, { mode: 0o700 }); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    // a breaker that died holding the claim: the claim is only ever held for microseconds
    try { if (Date.now() - statSync(claim).mtimeMs > Math.max(staleMs, 10_000)) rmdirSync(claim); } catch { /* gone */ }
    return false;
  }
  try {
    opts.beforeBreak?.();
    try { if (Date.now() - statSync(lock).mtimeMs > staleMs) rmdirSync(lock); } catch { /* gone or taken */ }
  } finally { try { rmdirSync(claim); } catch { /* already gone */ } }
  return true;
}

/** A short exclusive lock on a folder, for processes that run side by side. */
export function withLock<T>(dir: string, f: () => T, waitMs = 3000, opts: LockOptions = {}): T {
  const lock = join(dir, ".lock");
  const staleMs = opts.staleMs ?? 10_000;
  const until = Date.now() + waitMs;
  for (;;) {
    try { mkdirSync(lock, { mode: 0o700 }); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (breakStale(lock, staleMs, opts)) continue;
      if (Date.now() > until) throw new Error("state lock busy");
      Bun.sleepSync(5);
    }
  }
  try { return f(); } finally { try { rmdirSync(lock); } catch { /* already gone */ } }
}
