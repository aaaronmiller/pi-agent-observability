// Run by tests/buffer-concurrency.test.ts as a separate process: emits events or flushes against a receiver.
import { ObsClient } from "../../adapters/shared/obs-client";

const [mode, url, countArg] = process.argv.slice(2);
const c = new ObsClient({ session_id: `session-${process.pid}`, cwd: "/w", pool: "operator", tags: [] }, url, "t");
if (mode === "emit") {
  for (let i = 0; i < Number(countArg); i++) c.emit("custom", { custom_type: "x", data: i });
} else {
  const until = Date.now() + Number(countArg);
  while (Date.now() < until) { await c.flush(); await Bun.sleep(5); }
}
await c.drain(mode === "emit" ? 1 : 1);
