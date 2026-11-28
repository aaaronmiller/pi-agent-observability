// Runs one operation on a path that a test has made hostile (a FIFO, a hard link) and prints how it ended. A hang is the failure the
// parent test watches for with a timeout. Usage: bun fifo-probe.ts <mode> <folder>
import { join } from "node:path";
import { CaptureBuffer } from "../../adapters/shared/buffer.ts";
import { readFileNoFollow, readOwnerFile, withLock } from "../../adapters/shared/safe-fs.ts";

const [, , mode, dir] = process.argv;
const loss = (l: any) => ({ producer_id: "p", producer_epoch: 1, seq: 1, session_id: l.session_id, name: "capture.loss", payload: l });
const buffer = () => new CaptureBuffer(join(dir, "buf"), "p", { limitBytes: 1e6, machineId: "m", lossEvent: loss });
const say = (s: string) => console.log(s);
try {
  if (mode === "lock") { say("took:" + withLock(dir, () => "ran", 300)); }
  else if (mode === "append") { buffer().append({ producer_id: "p", producer_epoch: 1, seq: 1, name: "x", payload: {} }); say("took:appended"); }
  else if (mode === "peek") { say("took:" + JSON.stringify(buffer().peek(5))); }
  else if (mode === "count") { say("took:" + buffer().count()); }
  else if (mode === "nofollow") { say("took:" + readFileNoFollow(join(dir, "file"))); }
  else if (mode === "owner") { say("took:" + readOwnerFile(join(dir, "file"))); }
  else if (mode === "extension") {
    const extension = (await import("../../extension/pi-observability.ts")).default;
    const handlers = new Map<string, any>();
    const pi: any = { registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {}, on: (n: string, h: any) => handlers.set(n, h), version: "1.0.0" };
    extension(pi);
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => "s1", getSessionFile: () => undefined }, model: { provider: "p", id: "m" }, ui: { notify: () => {} } };
    await handlers.get("session_start")({ reason: "startup" }, ctx);
    say("took:session started");
  }
} catch (e) { say("refused:" + (e as Error).message); }
process.exit(0);
