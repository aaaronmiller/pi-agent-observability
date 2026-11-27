// Real-process worker: takes the shared lock repeatedly; inside it, claims a marker folder that must never already exist.
import { mkdirSync, readFileSync, rmdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "../../adapters/shared/safe-fs";

const [dir, rounds] = [process.argv[2], Number(process.argv[3])];
for (let i = 0; i < rounds; i++) {
  withLock(dir, () => {
    const marker = join(dir, "inside");
    try { mkdirSync(marker); } catch { appendFileSync(join(dir, "violations"), `${process.pid}\n`); return; }
    const n = Number(readFileSync(join(dir, "counter"), "utf8"));
    Bun.sleepSync(2);
    writeFileSync(join(dir, "counter"), String(n + 1));
    rmdirSync(marker);
  }, 60000, 1000);
}
