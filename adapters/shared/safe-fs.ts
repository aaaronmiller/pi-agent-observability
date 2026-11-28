/**
 * Owner-only local state helpers: folders at mode 0700, files at mode 0600, atomic replacement,
 * and a refusal to follow a link anywhere on the way. Used by every module that keeps local state.
 */
import { closeSync, constants, readdirSync, chmodSync, fstatSync, ftruncateSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync } from "node:fs";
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
// A FIFO opened for reading without O_NONBLOCK waits for a writer for ever. Every open of a path someone else could have
// replaced is non-blocking, and the descriptor is checked to be a regular file straight after (a FIFO is refused, never read).
const NONBLOCK = constants.O_NONBLOCK;

/** Opens a file for reading with no link followed; null when it does not exist; throws on a link or a file that is not a regular one. */
function openRegularForRead(path: string, what: string): number | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK); } catch (e) {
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
  const st = fstatSync(fd);
  if ((st.mode & 0o077) !== 0) { closeSync(fd); throw new Error("state file is not owner-only"); }
  if (st.nlink > 1) { closeSync(fd); throw new Error("state file has another hard link"); }
  return readAll(fd, maxBytes);
}

/** An owner-only regular file opened for reading: its descriptor, size and identity (inode); null when it does not exist. The caller closes the descriptor. */
export function openOwnerRead(path: string): { fd: number; size: number; ino: number } | null {
  const fd = openRegularForRead(path, "state file");
  if (fd === null) return null;
  const st = fstatSync(fd);
  if ((st.mode & 0o077) !== 0) { closeSync(fd); throw new Error("state file is not owner-only"); }
  if (st.nlink > 1) { closeSync(fd); throw new Error("state file has another hard link"); }
  return { fd, size: st.size, ino: st.ino };
}

/** Reads up to `length` bytes at `position` from an open descriptor; fewer only at the end of the file. */
export function readAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let off = 0;
  while (off < length) { const n = readSync(fd, buf, off, length - off, position + off); if (n <= 0) break; off += n; }
  return buf.subarray(0, off);
}

/** Overwrites the start of an owner-only file in place (created at mode 0600 when missing) with one write; no link is followed. For a tiny record whose damage is detected by its reader. */
export function writeOwnerInPlace(path: string, data: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | NOFOLLOW | NONBLOCK, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || st.nlink > 1) throw new Error("state file is not an owner-only regular file");
    writeSync(fd, data, 0);
  } finally { closeSync(fd); }
}

/**
 * Writes a small record in place: the data and a newline from the start of the file, then the file is cut to that length. A reader
 * takes the first line only, so a stale tail left by a crash between the two calls is never read. No fsync: the record is only a hint
 * or a progress mark whose damage its reader detects.
 */
export function writeOwnerRecord(path: string, data: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | NOFOLLOW | NONBLOCK, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || st.nlink > 1) throw new Error("state file is not an owner-only regular file");
    const line = `${data}\n`;
    writeSync(fd, line, 0);
    if (st.size > Buffer.byteLength(line)) ftruncateSync(fd, Buffer.byteLength(line));
  } finally { closeSync(fd); }
}

/** Size of a regular file with no link followed; -1 when it is missing or is not a regular file. */
export function ownerFileSize(path: string): number {
  try { const st = lstatSync(path); return st.isFile() ? st.size : -1; } catch { return -1; }
}

/** Makes the finished file `tmp` the file `path`: syncs it, then one rename. Refuses when `path` is a link or not a regular file. */
export function promoteOwnerFile(tmp: string, path: string): void {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) throw new Error("state file is a link");
    if (!st.isFile()) throw new Error("state file is not a regular file");
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  const fd = openSync(tmp, constants.O_RDWR | NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
}

/** Removes a regular file without following a link; true when something was removed. A missing file is not an error. */
export function removeOwnerFile(path: string): boolean {
  try {
    const st = lstatSync(path);
    if (st.isDirectory()) return false;
    unlinkSync(path);
    return true;
  } catch { return false; }
}

/** Read any regular file with no link followed (for a file another tool wrote). Returns null when it does not exist. */
export function readFileNoFollow(path: string, maxBytes = 1024 * 1024): string | null {
  const fd = openRegularForRead(path, "file");
  return fd === null ? null : readAll(fd, maxBytes);
}

/**
 * Removes the leftover temporary files of a crashed write: regular files in `dir` named `<prefix>...<anything>.tmp` that have not been
 * touched for `olderThanMs` (a write in progress touches its file all the time). A link or a folder is never followed or removed.
 * Returns how many were removed.
 */
export function removeStaleTemps(dir: string, prefix: string, olderThanMs: number, now = Date.now()): number {
  let removed = 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const n of names) {
    if (!n.startsWith(prefix) || !n.endsWith(".tmp")) continue;
    const p = join(dir, n);
    try {
      const st = lstatSync(p);
      if (!st.isFile() || now - st.mtimeMs < olderThanMs) continue;
      unlinkSync(p);
      removed++;
    } catch { /* gone already, or not ours to remove */ }
  }
  return removed;
}

/** Sets a damaged owner file aside under a new name (kept for inspection) so a fresh one can take its place; a link is renamed, never followed. */
export function setAsideOwnerFile(path: string, suffix: string): void {
  renameSync(path, `${path}.${suffix}`);
}

/**
 * The last `maxBytes` bytes of a file that is not ours to change (a harness transcript), read without ever blocking the caller:
 * opened with no link followed and non-blocking (a named pipe is refused, not waited on), checked to be a regular file on the open
 * descriptor, and read for at most `maxBytes`, whatever its size. `whole` says the window began at the start of the file. Null when it
 * does not exist; throws on a link or anything that is not a regular file.
 */
export function readTailNoFollow(path: string, maxBytes: number): { text: string; whole: boolean } | null {
  const fd = openRegularForRead(path, "transcript");
  if (fd === null) return null;
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) { const n = readSync(fd, buf, off, len - off, size - len + off); if (n <= 0) break; off += n; }
    return { text: buf.subarray(0, off).toString("utf8"), whole: len === size };
  } finally { closeSync(fd); }
}

/**
 * Write to a new, exclusively created, randomly named file at mode 0600 (no link followed) then rename over the
 * target. Refuses when the target is a link or not a regular file. A planted link at any guessable name is never touched.
 */
export function atomicWriteOwnerOnly(path: string, data: string | Uint8Array, sync = true): void {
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
    if (sync) fsyncSync(fd);
  } finally { closeSync(fd); }
  try { renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
}

/** Opens an append-only, owner-only, no-follow file; returns the descriptor after checking it is a regular owner-only file. */
export function openOwnerAppend(path: string): { fd: number; size: number; ino: number } {
  const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | NOFOLLOW | NONBLOCK, 0o600);
  const st = fstatSync(fd);
  if (!st.isFile() || (st.mode & 0o077) !== 0) { closeSync(fd); throw new Error("state file is not an owner-only regular file"); }
  if (st.nlink > 1) { closeSync(fd); throw new Error("state file has another hard link"); }
  return { fd, size: st.size, ino: st.ino };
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

/**
 * Waits without spinning, on any runtime (the extension runs under node, where there is no Bun): Atomics.wait on a
 * private shared buffer sleeps the thread; where that is not allowed, a short busy wait stands in.
 */
let sleepCell: Int32Array | null | undefined;
export function syncSleep(ms: number): void {
  if (sleepCell === undefined) {
    try { sleepCell = typeof SharedArrayBuffer === "function" && typeof Atomics === "object" ? new Int32Array(new SharedArrayBuffer(4)) : null; } catch { sleepCell = null; }
  }
  if (sleepCell) {
    try { Atomics.wait(sleepCell, 0, 0, ms); return; } catch { sleepCell = null; }
  }
  const end = Date.now() + ms;
  while (Date.now() < end) { /* short wait where the thread may not sleep */ }
}

export interface LockOptions { staleMs?: number; /** test hook: runs after a lock is judged stale and before it is removed */ beforeBreak?: () => void; }

const OWNER_FILE = "owner";

/** The start time of a process on systems that expose it (so a reused process number is not mistaken for the holder); null elsewhere. */
function processStart(pid: number): string | null {
  try {
    // A /proc file reports a size of zero, so a size-driven read sees nothing: it is read to the end here (the kernel's own file, not a link to follow).
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null; // field 22 overall
  } catch { return null; }
}

type Owner = { pid: number; start: string | null; token: string };

function readOwner(lock: string): Owner | null {
  try {
    const text = readFileNoFollow(join(lock, OWNER_FILE), 512);
    if (!text) return null;
    const [pid, start, token] = text.trim().split(" ");
    if (!/^\d+$/.test(pid ?? "") || !token) return null;
    return { pid: Number(pid), start: start === "-" ? null : start, token };
  } catch { return null; }
}

/** True when the process that took the lock still runs (the same process, not a later one with the same number). */
function holderAlive(o: Owner): boolean {
  try { process.kill(o.pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return false; /* EPERM: it exists */ }
  const now = processStart(o.pid);
  if (o.start !== null && now !== null && now !== o.start) return false;
  return true;
}

function removeLock(lock: string): void {
  try { unlinkSync(join(lock, OWNER_FILE)); } catch { /* none or gone */ }
  rmdirSync(lock);
}

/**
 * Breaks a stale lock so that two processes can never both believe they broke it. A lock is stale when it is old
 * and its holder is gone, or at once when the recorded holder is provably gone; a lock whose holder process is alive is never broken. Breaking is itself guarded by an
 * exclusive claim folder; the judgement is made again under the claim, so a fresh lock taken by another process
 * after this one first looked is never removed. Returns true when the caller should try to take the lock again at once.
 */
function breakStale(lock: string, staleMs: number, opts: LockOptions): boolean {
  const judge = (): "gone" | "stale" | "held" => {
    let ageMs = 0;
    try { ageMs = Date.now() - statSync(lock).mtimeMs; } catch { return "gone"; }
    const owner = readOwner(lock);
    // A recorded holder (process number plus start time) that is provably gone: the lock is free now, however young it is.
    if (owner && !holderAlive(owner)) return "stale";
    if (owner) return "held"; // alive, or liveness cannot be told: never broken
    // No owner file: the lock is being made, or is from before owners were kept; liveness is unknown, so age decides.
    return ageMs > staleMs ? "stale" : "held";
  };
  const first = judge();
  if (first === "gone") return true;
  if (first === "held") return false;
  const claim = `${lock}.break`;
  try { mkdirSync(claim, { mode: 0o700 }); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    // a breaker that died holding the claim: the claim is only ever held for microseconds
    try { if (Date.now() - statSync(claim).mtimeMs > Math.max(staleMs, 10_000)) rmdirSync(claim); } catch { /* gone */ }
    return false;
  }
  try {
    opts.beforeBreak?.();
    if (judge() === "stale") { try { removeLock(lock); } catch { /* gone or taken */ } }
  } finally { try { rmdirSync(claim); } catch { /* already gone */ } }
  return true;
}

/** A short exclusive lock on a folder, for processes that run side by side. Each lock names its owner; only the owner removes it. */
export function withLock<T>(dir: string, f: () => T, waitMs = 3000, opts: LockOptions = {}): T {
  const lock = join(dir, ".lock");
  const staleMs = opts.staleMs ?? 10_000;
  const until = Date.now() + waitMs;
  const token = randomBytes(12).toString("hex");
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      try {
        const fd = openSync(join(lock, OWNER_FILE), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
        try { writeSync(fd, `${process.pid} ${processStart(process.pid) ?? "-"} ${token}\n`); } finally { closeSync(fd); }
      } catch (e) { try { removeLock(lock); } catch { /* gone */ } throw e; }
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (breakStale(lock, staleMs, opts)) continue;
      if (Date.now() > until) throw new Error("state lock busy");
      syncSleep(5);
    }
  }
  try { return f(); } finally {
    // Only the owner removes the lock: one that was broken and retaken meanwhile belongs to someone else now.
    if (readOwner(lock)?.token === token) { try { removeLock(lock); } catch { /* already gone */ } }
  }
}
