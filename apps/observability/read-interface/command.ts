/** The read interface as a command: same questions, same answers as the service (research R-16). */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { openEventStore, type EventStore } from "../db.js";
import { createReadService } from "./service.js";
import { loadSettings, settingValue } from "../settings.js";

export type CommandResult = { code: number; stdout: string };

/** Exit 0: answered. 2: question refused. 3: the store cannot be reached. */
export async function runReadCommand(argv: string[], opts: { now?: () => number; env?: Record<string, string | undefined> } = {}): Promise<CommandResult> {
  const [question, ...rest] = argv;
  const flag = (n: string) => {
    const i = rest.indexOf(`--${n}`);
    if (i >= 0) return rest[i + 1];
    const kebab = n.replace(/_/g, "-");
    if (kebab !== n) {
      const j = rest.indexOf(`--${kebab}`);
      if (j >= 0) return rest[j + 1];
    }
    return undefined;
  };
  const env = opts.env ?? process.env;
  const settings = loadSettings({ env });
  const storePath = flag("store") ?? (settings.ok ? settingValue<string>(settings.settings, "store_path") : "");
  let store: EventStore | null = null;
  const token = randomBytes(16).toString("hex"); // used only inside this process
  const svc = createReadService({
    store: () => {
      if (!storePath || !existsSync(storePath)) throw new Error("no store file at the store path");
      return (store ??= openEventStore(storePath));
    },
    token, now: opts.now, partsRoot: env.OBS_PARTS_ROOT || null, eventsVersionFile: join(import.meta.dir, "..", "VERSION"),
  });
  const params = new URLSearchParams();
  for (const k of ["session", "task", "attempt", "from", "to", "skill", "producer_id", "producer_epoch", "seq", "kind", "limit", "order"]) {
    const v = flag(k);
    if (v !== undefined) params.set(k, v);
  }
  const res = svc.handle(new Request(`http://127.0.0.1/read/${encodeURIComponent(question ?? "")}?${params}`, { headers: { Authorization: `Bearer ${token}`, Host: "127.0.0.1" } }));
  const body = await res.text();
  try { store?.close(); } catch { /* closed already */ }
  if (res.status === 404) return { code: 2, stdout: body };
  if (res.status !== 200) return { code: 2, stdout: body };
  return { code: (JSON.parse(body).state === "unavailable" ? 3 : 0), stdout: body };
}

if (import.meta.main) {
  const r = await runReadCommand(process.argv.slice(2));
  console.log(r.stdout);
  process.exit(r.code);
}
