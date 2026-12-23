import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessToken, LOCAL_STORE } from "../adapters/shared/access-token.ts";

test("the store's own file wins for this machine's store, and only there", () => {
  const dir = mkdtempSync(join(tmpdir(), "obs-token-"));
  const file = join(dir, "env");
  const env = { OBS_AUTH_TOKEN: "stale-value-of-an-open-session" };
  try {
    expect(accessToken(LOCAL_STORE, env, file)).toBe(env.OBS_AUTH_TOKEN);
    writeFileSync(file, "OBS_AUTH_TOKEN_READ_ONLY=reader\nOBS_AUTH_TOKEN='current'\n");
    expect(accessToken(LOCAL_STORE + "/", env, file)).toBe("current");
    expect(accessToken("http://localhost:43190", env, file)).toBe("current");
    expect(accessToken("http://127.0.0.1:43191", env, file)).toBe(env.OBS_AUTH_TOKEN);
    writeFileSync(file, "OBS_AUTH_TOKEN=\n");
    expect(accessToken(LOCAL_STORE, env, file)).toBe(env.OBS_AUTH_TOKEN);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
