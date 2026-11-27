// Real-process worker: takes the lock, logs when it is inside and when it leaves, and holds it for a while.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "../../adapters/shared/safe-fs";

const [dir, label, staleMs, holdMs, waitMs] = [process.argv[2], process.argv[3], Number(process.argv[4]), Number(process.argv[5]), Number(process.argv[6])];
withLock(dir, () => {
  appendFileSync(join(dir, "log"), `${label} in ${performance.timeOrigin + performance.now()}\n`);
  Bun.sleepSync(holdMs);
  appendFileSync(join(dir, "log"), `${label} out ${performance.timeOrigin + performance.now()}\n`);
}, waitMs, { staleMs });
