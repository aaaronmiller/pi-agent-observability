// Runs under plain node (through jiti, the way pi loads an extension): fills a capture buffer to its limit, then measures
// the CPU time of each further emit and the longest single stall. Prints one JSON line.
// Usage: node buffer-at-limit.mjs <jiti-folder> <buffer.ts> <folder> <limit-bytes> <emits>
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { statSync } from "node:fs";
const [, , jitiDir, bufferTs, dir, limitText, emitsText] = process.argv;
const { createJiti } = await import(pathToFileURL(join(jitiDir, "lib", "jiti.mjs")).href);
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false });
const { CaptureBuffer } = await jiti.import(bufferTs);
const limit = Number(limitText);
const emits = Number(emitsText);
const loss = (l) => ({ producer_id: "p", producer_epoch: 1, seq: 9_000_000 + l.from_seq, session_id: l.session_id, name: "capture.loss", kind: "risk", payload: l });
const b = new CaptureBuffer(join(dir, "buf"), "p", { limitBytes: limit, machineId: "m", lossEvent: loss });
let seq = 0;
const ev = () => ({ producer_id: "p", producer_epoch: 1, seq: seq++, session_id: "s", name: "heartbeat", payload: { pad: "x".repeat(200) } });
while (true) { b.append(ev()); let size = 0; try { size = statSync(b.path).size; } catch { /* none */ } if (size > limit - 2000) break; }
const times = [];
for (let i = 0; i < emits; i++) {
  const c0 = process.cpuUsage();
  b.append(ev());
  const c = process.cpuUsage(c0);
  times.push((c.user + c.system) / 1000);
  if (i % 10 === 9) b.maintain(5); // the drainer's bounded upkeep runs between emits, outside the emit
}
b.settle();
const sorted = [...times].sort((a, b2) => a - b2);
console.log(JSON.stringify({ median: sorted[Math.floor(sorted.length / 2)], max: sorted[sorted.length - 1], slow: times.filter((t) => t > 50).length, size: statSync(b.path).size }));
