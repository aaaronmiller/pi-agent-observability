/**
 * The access token a hook adapter sends. For this machine's own store the owner-only file the store itself starts from is
 * the source, read on every start: a session opened before the token was changed still holds the old value in its environment,
 * and its failed sends would put every other session's sender into the cool-down. Any other store uses OBS_AUTH_TOKEN.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { readOwnerFile } from "./safe-fs.ts";

export const LOCAL_STORE = "http://127.0.0.1:43190";

export function accessToken(serverUrl: string, env: Record<string, string | undefined> = process.env, file = join(homedir(), ".config/observability-events/env")): string {
  const given = env.OBS_AUTH_TOKEN ?? "";
  if (serverUrl.replace(/\/+$/, "").replace("//localhost:", "//127.0.0.1:") !== LOCAL_STORE) return given;
  try {
    const value = /^OBS_AUTH_TOKEN=(.*)$/m.exec(readOwnerFile(file, 64 * 1024) ?? "")?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
    return value || given;
  } catch {
    return given;
  }
}
