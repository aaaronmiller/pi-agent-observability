// Loads an extension file the way pi does: through jiti (strict parse; a duplicate declaration is an error) under node.
// Usage: node load-extension.mjs <jiti-folder> <extension-file>
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const [, , jitiDir, file] = process.argv;
const { createJiti } = await import(pathToFileURL(join(jitiDir, "lib", "jiti.mjs")).href);
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false });
const m = await jiti.import(file);
if (typeof m.default !== "function") throw new Error("the extension has no default function");
console.log("loaded");
