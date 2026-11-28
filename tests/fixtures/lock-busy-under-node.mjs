// Runs under plain node (through jiti, the way pi loads an extension): takes a lock that a live process holds, then asks for it
// with a short wait. Prints the failure message. Usage: node lock-busy-under-node.mjs <jiti-folder> <safe-fs.ts> <folder>
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
const [, , jitiDir, safeFs, dir] = process.argv;
const { createJiti } = await import(pathToFileURL(join(jitiDir, "lib", "jiti.mjs")).href);
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false });
const { withLock } = await jiti.import(safeFs);
mkdirSync(join(dir, ".lock"), { mode: 0o700 });
writeFileSync(join(dir, ".lock", "owner"), `${process.pid} - held-by-this-process\n`);
try { withLock(dir, () => "got it", 100); console.log("no error"); } catch (e) { console.log(String(e.message)); }
