/**
 * A guard for tests. When OBS_TEST_GUARD names a folder, any store path outside that folder throws, so a
 * test that forgot to set its own store can never open the operator's real one. Unset, it does nothing.
 */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

function real(p: string): string {
  const abs = resolve(p);
  const tail: string[] = [];
  let cur = abs;
  while (!existsSync(cur) && dirname(cur) !== cur) { tail.unshift(basename(cur)); cur = dirname(cur); }
  let base = cur;
  try { base = realpathSync(cur); } catch { /* use as is */ }
  return join(base, ...tail);
}

export function assertInsideGuard(path: string, env: Record<string, string | undefined> = process.env): void {
  const guard = env.OBS_TEST_GUARD;
  if (!guard || path === ":memory:" || path === "") return; // an in-memory store touches no file
  const g = real(guard);
  const p = real(path);
  if (p !== g && !p.startsWith(g + sep)) throw new Error("store path is outside the test guard folder");
}
