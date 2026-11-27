import { afterAll, describe, expect, test } from "bun:test";
import { hostname, tmpdir } from "node:os";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { machineId } from "../adapters/shared/machine-id";

const roots: string[] = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-mid-")); roots.push(d); return join(d, "state"); };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

describe("machine identity", () => {
  test("is generated once, stable across calls and processes, and kept owner-only", () => {
    const dir = fresh();
    const a = machineId({ dir });
    const b = machineId({ dir });
    expect(a).toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9._-]{1,64}$/);
    expect(statSync(join(dir, "machine-id")).mode & 0o777).toBe(0o600);
  });
  test("never equals or contains the host name", () => {
    const h = hostname().toLowerCase();
    for (let i = 0; i < 5; i++) {
      const id = machineId({ dir: fresh() }).toLowerCase();
      expect(id).not.toBe(h);
      if (h.length >= 3) expect(id.includes(h)).toBe(false);
    }
  });
  test("a value set in the settings wins when it is a plain identifier", () => {
    expect(machineId({ dir: fresh(), setting: "machine-a" })).toBe("machine-a");
  });
  test("a setting that would be a host name is replaced by the generated identity", () => {
    const h = hostname();
    const id = machineId({ dir: fresh(), setting: h });
    expect(id.toLowerCase()).not.toBe(h.toLowerCase());
  });
  test("a damaged identity file is refused", () => {
    const dir = fresh();
    machineId({ dir });
    writeFileSync(join(dir, "machine-id"), "bad id with spaces", { mode: 0o600 });
    expect(() => machineId({ dir })).toThrow();
  });
});
