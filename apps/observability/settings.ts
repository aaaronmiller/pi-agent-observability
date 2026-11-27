/**
 * Settings with defaults and standing (data-model.md, Setting).
 * Every setting has a default, so the component works before anything is configured.
 * The access token itself is never a setting: `access_token_variable` names the variable that holds it.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseSourceList } from "./sources.js";

export type Standing = "from_record" | "estimated" | "provisional";
export type Setting = { name: string; value: unknown; default: unknown; standing: Standing };
export type Settings = Record<SettingName, Setting>;

export const SETTING_NAMES = [
  "alert_time", "stale_age", "retention", "tool_failure_repeat", "provider_error_burst",
  "context_share_no_compaction", "capture_buffer_size", "short_generation_time",
  "access_token_variable", "listen_address", "local_state_folder", "store_path", "machine_id",
  "source_list", "expected_pairs", "aggregate_freshness", "living_documents_intake_address", "gateway_record_location",
] as const;
export type SettingName = (typeof SETTING_NAMES)[number];

const MAX_SETTINGS_FILE_BYTES = 64 * 1024;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

type Env = Record<string, string | undefined>;

export function defaultsFor(env: Env): Record<SettingName, { value: unknown; standing: Standing }> {
  const base = env.XDG_STATE_HOME || join(env.HOME || ".", ".local", "state");
  const folder = join(base, "observability-events");
  return {
    alert_time: { value: 120, standing: "estimated" }, // seconds after the delivery or report last expected
    stale_age: { value: { interval_multiple: 2, fallback_seconds: 300 }, standing: "estimated" },
    retention: { value: null, standing: "estimated" }, // null: no end
    tool_failure_repeat: { value: { count: 3, within_seconds: 600 }, standing: "estimated" },
    provider_error_burst: { value: { count: 5, within_seconds: 300 }, standing: "estimated" },
    context_share_no_compaction: { value: 90, standing: "from_record" }, // percent
    capture_buffer_size: { value: 50 * 1024 * 1024, standing: "estimated" }, // bytes per machine
    short_generation_time: { value: 50, standing: "from_record" }, // milliseconds
    access_token_variable: { value: "OBS_AUTH_TOKEN", standing: "provisional" },
    listen_address: { value: "127.0.0.1", standing: "from_record" },
    local_state_folder: { value: folder, standing: "provisional" },
    store_path: { value: join(folder, "events.sqlite"), standing: "provisional" },
    machine_id: { value: null, standing: "provisional" }, // null: generated once and kept in the local state folder
    source_list: { value: [], standing: "provisional" }, // empty: every source that has sent an event
    aggregate_freshness: { value: 300, standing: "provisional" }, // seconds of silence after which a running session leaves the aggregate (H-35)
    expected_pairs: { value: null, standing: "provisional" }, // null: every pair that has sent an event
    living_documents_intake_address: { value: null, standing: "provisional" },
    gateway_record_location: { value: null, standing: "provisional" },
  };
}

function check(name: SettingName, v: unknown): string | null {
  const num = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0;
  switch (name) {
    case "alert_time": case "aggregate_freshness": case "context_share_no_compaction": case "capture_buffer_size": case "short_generation_time":
      return num(v) ? null : "must be a non-negative number";
    case "retention": return v === null || num(v) ? null : "must be null or a non-negative number";
    case "access_token_variable":
      return typeof v === "string" && VARIABLE_NAME.test(v) ? null : "must be an environment variable name, never a value";
    case "listen_address": case "local_state_folder": case "store_path":
      return typeof v === "string" && v.length > 0 && v.length < 4096 ? null : "must be a non-empty text";
    case "machine_id": return v === null || (typeof v === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(v)) ? null : "must be null or a short plain identifier";
    case "living_documents_intake_address": case "gateway_record_location":
      return v === null || (typeof v === "string" && v.length < 4096) ? null : "must be null or text";
    case "source_list": {
      if (!Array.isArray(v) || v.length > 1000) return "must be a list of at most 1000 entries";
      const p = parseSourceList(v);
      return p.ok ? null : p.reason;
    }
    case "expected_pairs": return v === null || (Array.isArray(v) && v.length <= 1000) ? null : "must be null or a list of at most 1000 entries";
    case "stale_age": case "tool_failure_repeat": case "provider_error_burst":
      return v !== null && typeof v === "object" && !Array.isArray(v) ? null : "must be an object";
  }
}

export type LoadResult = { ok: true; settings: Settings } | { ok: false; reason: string };

/** Defaults, overlaid by one JSON settings file when given. Unknown names and bad values refuse the whole file. */
export function loadSettings(opts: { env?: Env; file?: string } = {}): LoadResult {
  const env = opts.env ?? (process.env as Env);
  const defs = defaultsFor(env);
  const settings = {} as Settings;
  for (const n of SETTING_NAMES) settings[n] = { name: n, value: defs[n].value, default: defs[n].value, standing: defs[n].standing };
  if (opts.file) {
    if (!existsSync(opts.file)) return { ok: false, reason: "settings file not found" };
    if (statSync(opts.file).size > MAX_SETTINGS_FILE_BYTES) return { ok: false, reason: "settings file too large" };
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(opts.file, "utf8")); } catch { return { ok: false, reason: "settings file is not valid JSON" }; }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "settings file must hold one object" };
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!(SETTING_NAMES as readonly string[]).includes(k)) return { ok: false, reason: `unknown setting: ${k.slice(0, 64)}` };
      const bad = check(k as SettingName, v);
      if (bad) return { ok: false, reason: `setting ${k} ${bad}` };
      settings[k as SettingName].value = v;
    }
  }
  return { ok: true, settings };
}

export function settingValue<T = unknown>(s: Settings, name: SettingName): T {
  return s[name].value as T;
}
