/**
 * A working folder maps to a stable placeholder project identity (REQ-008, REQ-174). The identity goes into
 * the shared store; the folder path stays in owner-only local state, in the Session folder rows
 * (data-model.md): session_id, project_id, folder_path.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { atomicWriteOwnerOnly, ensureOwnerDir, readOwnerFile, withLock } from "./safe-fs";

type Doc = { projects: Record<string, string>; sessions: Record<string, { project_id: string; folder_path: string; at?: number }> };

/** How many session rows (newest kept) and folder rows the file holds; older rows are dropped when it is next written. */
export const MAX_SESSION_ROWS = 1000;
export const MAX_PROJECT_ROWS = 5000;

export class ProjectIdentity {
  private readonly file: string;
  /** What this process has already written for a session and folder, so an emit that repeats it touches no file. */
  private readonly known = new Map<string, string>();
  constructor(readonly dir: string, private readonly o: { maxSessions?: number; maxProjects?: number } = {}) { this.file = join(dir, "session-folders.json"); }

  private load(): Doc {
    const text = readOwnerFile(this.file);
    if (text === null) return { projects: {}, sessions: {} };
    try {
      const d = JSON.parse(text) as Doc;
      if (d && typeof d.projects === "object" && typeof d.sessions === "object") return d;
    } catch { /* fall through */ }
    throw new Error("session folder file is damaged");
  }

  /** The identity of a folder for a session; the same folder always gives the same identity on this machine. */
  identify(sessionId: string, folder: string): string {
    const memo = `${sessionId}\u0000${folder}`;
    const have = this.known.get(memo);
    if (have !== undefined) return have;
    ensureOwnerDir(this.dir);
    const id = withLock(this.dir, () => {
      const doc = this.load();
      const id = doc.projects[folder] ?? `project-${randomBytes(5).toString("hex")}`;
      doc.projects[folder] = id;
      doc.sessions[sessionId] = { project_id: id, folder_path: folder, at: Date.now() };
      this.bound(doc);
      atomicWriteOwnerOnly(this.file, JSON.stringify(doc));
      return id;
    });
    if (this.known.size >= 4096) this.known.clear();
    this.known.set(memo, id);
    return id;
  }

  /** Drops the oldest session rows past the limit, then folder rows no kept session points at, so the file cannot grow without end. */
  private bound(doc: Doc): void {
    const maxSessions = this.o.maxSessions ?? MAX_SESSION_ROWS, maxProjects = this.o.maxProjects ?? MAX_PROJECT_ROWS;
    const ids = Object.keys(doc.sessions);
    if (ids.length > maxSessions) {
      ids.sort((a, b) => (doc.sessions[a].at ?? 0) - (doc.sessions[b].at ?? 0));
      for (const gone of ids.slice(0, ids.length - maxSessions)) delete doc.sessions[gone];
    }
    const folders = Object.keys(doc.projects);
    if (folders.length > maxProjects) {
      const used = new Set(Object.values(doc.sessions).map((r) => r.project_id));
      for (const f of folders) { if (Object.keys(doc.projects).length <= maxProjects) break; if (!used.has(doc.projects[f])) delete doc.projects[f]; }
    }
  }

  /** The folder of a session, from local state only. */
  folderOf(sessionId: string): string | null {
    return this.load().sessions[sessionId]?.folder_path ?? null;
  }
}

const instances = new Map<string, ProjectIdentity>();

/** One instance per state folder, so what it has already written is remembered from one emit to the next. */
export function defaultProjectIdentity(env: Record<string, string | undefined> = process.env): ProjectIdentity {
  const base = env.OBS_LOCAL_STATE || join(env.XDG_STATE_HOME || join(env.HOME || ".", ".local", "state"), "observability-events");
  let p = instances.get(base);
  if (!p) { p = new ProjectIdentity(base); instances.set(base, p); }
  return p;
}
