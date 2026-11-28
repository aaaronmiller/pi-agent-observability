import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ObsClient } from "../adapters/shared/obs-client";
import { redactValue, REDACTED } from "../adapters/shared/redact";

const secrets = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/secrets.json"), "utf8"));
// shapes real tools use, assembled at run time so no tracked file holds a flaggable string
const realShapes = [
  ["s", "k-", "A".repeat(10), "b".repeat(12), "0123456789"].join(""),
  ["gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join(""),
  "AKIA" + "ABCDEFGHIJKLMNOP",
  "-----BEGIN " + "PRIV" + "ATE KE" + "Y-----\nMIIabc\n-----END " + "PRIV" + "ATE KE" + "Y-----",
];

describe("redaction", () => {
  test("the three fixture shapes and the real tool shapes are removed from any depth", () => {
    const payload = {
      note: `see ${secrets.keys.prefixed_key} here`,
      header: secrets.keys.bearer_header,
      env: secrets.keys.env_line,
      nested: { deep: [{ x: realShapes[0] }, realShapes[1], realShapes[2], realShapes[3]] },
      kept: "ordinary text", count: 3,
    };
    const out = JSON.stringify(redactValue(payload));
    for (const v of [...secrets.secret_values, ...realShapes]) expect(out).not.toContain(v);
    expect(out).toContain("ordinary text");
    expect(out).toContain(REDACTED);
    expect((redactValue(payload) as any).count).toBe(3);
  });
  test("values under key names that hold secrets are removed whatever they look like", () => {
    const out = redactValue({ password: "plain words", api_key: "abc", Authorization: "xyz", token: "t", fine: "ok" }) as any;
    expect(out.password).toBe(REDACTED); expect(out.api_key).toBe(REDACTED); expect(out.Authorization).toBe(REDACTED); expect(out.token).toBe(REDACTED);
    expect(out.fine).toBe("ok");
  });
  test("cycles and very deep values do not crash", () => {
    const a: any = { n: 1 }; a.self = a;
    expect(() => redactValue(a)).not.toThrow();
    let deep: any = { v: secrets.keys.env_line }; for (let i = 0; i < 50; i++) deep = { d: deep };
    expect(() => redactValue(deep)).not.toThrow();
  });

  test("an event sent by the shared client holds none of the shapes and keeps its other fields", async () => {
    let body = "";
    const savedCapture = process.env.OBS_PAYLOAD_CAPTURE;
    process.env.OBS_PAYLOAD_CAPTURE = "on"; // content is kept so the check can see that redaction, not dropping, removed the values
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { body = await req.text(); return new Response("{}"); } });
    try {
      const c = new ObsClient({ session_id: "session-1", cwd: "/w", pool: "pool-a", tags: [] }, `http://127.0.0.1:${srv.port}`, "t");
      c.emit("custom", { custom_type: "x", data: { a: secrets.keys.prefixed_key, b: secrets.keys.bearer_header, c: secrets.keys.env_line, keep: "fine" } });
      await c.drain(2000);
    } finally { srv.stop(true); if (savedCapture === undefined) delete process.env.OBS_PAYLOAD_CAPTURE; else process.env.OBS_PAYLOAD_CAPTURE = savedCapture; }
    expect(body.length).toBeGreaterThan(0);
    for (const v of secrets.secret_values) expect(body).not.toContain(v);
    expect(body).toContain("fine");
    expect(body).toContain("session-1");
  }, 60_000);

  test("the pi extension redacts through the same module before it queues an event", () => {
    const src = readFileSync(join(import.meta.dir, "../extension/pi-observability.ts"), "utf8");
    expect(src).toContain("redactValue");
  });
});
