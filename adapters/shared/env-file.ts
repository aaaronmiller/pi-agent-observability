/**
 * Reading a working-folder `.env` file. The folder an agent is started in is not trusted with the extension's
 * safety settings: only the names listed here may come from it. The state folder, the disable switch, payload
 * capture and the buffer and send limits are set by the operator's own environment, never by a file in a project.
 * Portable: no runtime-specific calls, so the pi extension can load it under node.
 */
export const ENV_FILE_ALLOWED: ReadonlySet<string> = new Set(["OBS_SERVER_URL", "OBS_AUTH_TOKEN", "OBS_POOL", "OBS_NAME", "OBS_TAG", "OBS_TAGS"]);

export function envFromFile(content: string): [string, string][] {
  const out: [string, string][] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!ENV_FILE_ALLOWED.has(key)) continue;
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    out.push([key, val]);
  }
  return out;
}
