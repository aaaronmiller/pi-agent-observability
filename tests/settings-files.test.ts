import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync } from "node:fs";

const root = join(import.meta.dir, "..");
const secrets = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/secrets.json"), "utf8"));
const FILES = [".env.sample", "deploy/pi-observability.service", "justfile", "tests/fixtures/settings/override.json"];

describe("settings files", () => {
  test("hold variable names, never a key or token value", () => {
    for (const f of FILES) {
      const t = readFileSync(join(root, f), "utf8");
      for (const v of [secrets.token, ...secrets.secret_values]) expect(t).not.toContain(v);
      expect(/OBS_AUTH_TOKEN\s*=\s*[A-Za-z0-9]/.test(t.replace(/\$\{[^}]*\}/g, ""))).toBe(false);
    }
  });
  test("no script, adapter or settings file sets a default token", () => {
    for (const f of [".env.sample", "justfile", "adapters/shared/obs-client.ts", "adapters/import-pi-sessions.ts", "adapters/install.sh", "scripts/spawn-fleet.sh", "scripts/validate-swimlane.ts", "deploy/link-remote-obs.sh", "deploy/pi-observability.service"]) {
      const t = readFileSync(join(root, f), "utf8");
      expect(/OBS_AUTH_TOKEN[^\n]*(:-|\?\?|\|\|)\s*["']?[A-Za-z0-9][^"'\s}]*["']?/.test(t)).toBe(false);
    }
  });
});
