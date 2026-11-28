// Probe 6 (review 6 follow-up): which way ends the socket of a client that stopped reading while 4.5 MB is queued for it?
// A minimal Bun.serve (not the real server) streams 4.5 MB to a paused raw client, then ends the response by one of these modes, and
// prints, every second for 14 s, the rows of /proc/net/tcp that belong to the pair (server side first) and `ss -tno` for them.
//   timeout-after-close   enqueue, close(), then server.timeout(req, 2)             (what apps/observability/server.ts does now)
//   timeout-early         server.timeout(req, 2) first, then enqueue and close()
//   error-at-expiry       enqueue, then after 2 s controller.error()
//   close-at-expiry       enqueue, then after 2 s controller.close()
//   stop-at-expiry        enqueue, close(), then after 2 s server.stop(true) (closes every connection: diagnostic only)
// Run: bun scripts/probe-never-read-ends.ts        (about 2 minutes; binds 127.0.0.1 on random ports; no other effects)
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { release as osRelease } from "node:os";

process.on("uncaughtException", (e) => console.log("  (uncaught in probe:", String(e), ")"));
const MODES = ["timeout-after-close", "timeout-early", "error-at-expiry", "close-at-expiry", "stop-at-expiry"];
const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, "0");
const rows = (a: number, b: number) => ["/proc/net/tcp", "/proc/net/tcp6"].flatMap((f) => { try { return readFileSync(f, "utf8").split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((x) => x.length > 3 && ((x[1].endsWith(":" + hex(a)) && x[2].endsWith(":" + hex(b))) || (x[1].endsWith(":" + hex(b)) && x[2].endsWith(":" + hex(a)))) ).map((x) => `${f.slice(-4)} ${x[1]}>${x[2]} st=${x[3]} q=${x[4]}`); } catch { return []; } });

async function run(mode: string) {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  let theReq!: Request;
  let srv: any;
  srv = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 30, fetch(req) {
    theReq = req;
    const stream = new ReadableStream<Uint8Array>({ start(c) { ctl = c; } }, { highWaterMark: 8 * 1024 * 1024 });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  } });
  const s = connect({ host: "127.0.0.1", port: srv.port });
  let got = 0, ended = false;
  s.on("data", (d) => { got += d.length; }); s.on("end", () => { ended = true; }); s.on("close", () => { ended = true; }); s.on("error", () => { ended = true; });
  s.write(`GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
  await Bun.sleep(300);
  s.pause(); // reads the answer head, then never reads again (as the tests' clients do)
  await Bun.sleep(300);
  const chunk = new Uint8Array(30_000).fill(97);
  if (mode === "timeout-early") srv.timeout(theReq, 2);
  for (let i = 0; i < 150; i++) ctl.enqueue(chunk);
  const t0 = Date.now();
  if (mode === "timeout-after-close") { ctl.enqueue(chunk); ctl.close(); srv.timeout(theReq, 2); }
  if (mode === "timeout-early") { ctl.close(); }
  if (mode === "error-at-expiry") setTimeout(() => { try { ctl.error(new Error("hold over")); } catch (e) { console.log("  error() threw", String(e)); } }, 2000);
  if (mode === "close-at-expiry") setTimeout(() => { try { ctl.close(); } catch (e) { console.log("  close() threw", String(e)); } }, 2000);
  if (mode === "stop-at-expiry") { ctl.close(); setTimeout(() => { try { srv.stop(true); } catch (e) { console.log("  stop threw", String(e)); } }, 2000); }
  console.log(`-- ${mode}`);
  for (let k = 0; k <= 14; k++) {
    console.log(`  t=${String(Date.now() - t0).padStart(5)} ms client_got=${got} client_saw_end=${ended} | ${rows(srv.port, s.localPort!).join(" ; ") || "no rows"}`);
    await Bun.sleep(1000);
  }
  try { const r = Bun.spawnSync(["ss", "-tno", `( sport = :${srv.port} or dport = :${srv.port} )`]); console.log("  ss:\n" + r.stdout.toString().split("\n").map((l) => "    " + l).join("\n")); } catch { console.log("  ss unavailable"); }
  s.destroy(); try { srv.stop(true); } catch { /* stopped */ }
}

console.log(`bun ${Bun.version} ${process.platform} ${osRelease()}`);
for (const m of MODES) await run(m);
