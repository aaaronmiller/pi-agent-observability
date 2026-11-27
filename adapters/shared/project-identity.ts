/**
 * A working folder maps to a stable placeholder project identity (REQ-008, REQ-174). The identity goes into
 * the shared store; the folder path stays in owner-only local state, in the Session folder rows
 * (data-model.md): session_id, project_id, folder_path.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { atomicWriteOwnerOnly, ensureOwnerDir, readOwnerFile, withLock } from "./safe-fs";

type Doc = { projects: Record<string, string>; sessions: Record<string, { project_id: string; folder_path: string }> };

export class ProjectIdentity {
  private readonly file: string;
  constructor(readonly dir: string) { this.file = join(dir, "session-folders.json"); }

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
    ensureOwnerDir(this.dir);
    return withLock(this.dir, () => {
      const doc = this.load();
      const id = doc.projects[folder] ?? `project-${randomBytes(5).toString("hex")}`;
      doc.projects[folder] = id;
      doc.sessions[sessionId] = { project_id: id, folder_path: folder };
      atomicWriteOwnerOnly(this.file, JSON.stringify(doc));
      return id;
    });
  }

  /** The folder of a session, from local state only. */
  folderOf(sessionId: string): string | null {
    return this.load().sessions[sessionId]?.folder_path ?? null;
  }
}

export function defaultProjectIdentity(env: Record<string, string | undefined> = process.env): ProjectIdentity {
  const base = env.OBS_LOCAL_STATE || join(env.XDG_STATE_HOME || join(env.HOME || ".", ".local", "state"), "observability-events");
  return new ProjectIdentity(base);
}
