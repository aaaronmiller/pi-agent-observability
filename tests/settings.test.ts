import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadSettings, SETTING_NAMES, settingValue } from "../apps/observability/settings";

const fx = (n: string) => join(import.meta.dir, "fixtures/settings", n);
const secrets = JSON.parse(await Bun.file(join(import.meta.dir, "fixtures/secrets.json")).text());
const env = { HOME: "/nonexistent-home" } as Record<string, string>;

describe("settings", () => {
  test("every setting of the data model exists with default and standing", () => {
    const s = loadSettings({ env });
    expect(SETTING_NAMES.length).toBe(18);
    for (const n of SETTING_NAMES) {
      expect(s.ok).toBe(true);
      if (!s.ok) return;
      const row = s.settings[n];
      expect(row.name).toBe(n);
      expect("default" in row).toBe(true);
      expect(["from_record", "estimated", "provisional"]).toContain(row.standing);
    }
  });

  test("with no settings file every default applies", () => {
    const s = loadSettings({ env });
    if (!s.ok) throw new Error("expected ok");
    for (const n of SETTING_NAMES) expect(s.settings[n].value).toEqual(s.settings[n].default);
    expect(settingValue(s.settings, "alert_time")).toBe(120);
    expect(settingValue(s.settings, "listen_address")).toBe("127.0.0.1");
    expect(s.settings.retention.value).toBeNull();
    expect(s.settings.capture_buffer_size.value).toBe(50 * 1024 * 1024);
    expect(s.settings.short_generation_time.value).toBe(50);
    expect(s.settings.context_share_no_compaction.value).toBe(90);
  });

  test("a value in a settings file is read and the default stays visible", () => {
    const s = loadSettings({ env, file: fx("override.json") });
    if (!s.ok) throw new Error("expected ok");
    expect(s.settings.alert_time.value).toBe(90);
    expect(s.settings.alert_time.default).toBe(120);
    expect(s.settings.retention.value).toBe(30);
    expect(s.settings.source_list.value).toHaveLength(1);
  });

  test("a settings file with an unknown name is refused", () => {
    const s = loadSettings({ env, file: fx("unknown.json") });
    expect(s.ok).toBe(false);
  });

  test("the token variable setting holds a name, never a value", () => {
    const pasted = loadSettings({ env, file: fx("token-pasted.json") });
    expect(pasted.ok).toBe(false);
    const withToken = loadSettings({ env: { ...env, OBS_AUTH_TOKEN: secrets.token } });
    if (!withToken.ok) throw new Error("expected ok");
    expect(withToken.settings.access_token_variable.value).toBe("OBS_AUTH_TOKEN");
    expect(JSON.stringify(withToken.settings)).not.toContain(secrets.token);
  });

  test("local state paths come from the environment at run time, not from a tracked value", () => {
    const s = loadSettings({ env: { ...env, XDG_STATE_HOME: "/state-fixture" } });
    if (!s.ok) throw new Error("expected ok");
    expect(String(s.settings.local_state_folder.value).startsWith("/state-fixture/")).toBe(true);
    expect(String(s.settings.store_path.value).startsWith(String(s.settings.local_state_folder.value))).toBe(true);
  });
});
