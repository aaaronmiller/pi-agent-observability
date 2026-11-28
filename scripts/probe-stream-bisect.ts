// Probe 3: builds the real stream response up in steps and says at which step the client socket stops ending after controller.close().
// Run: bun scripts/probe-stream-bisect.ts   (about 1 minute; one line per step: ENDED after N ms, or NOT ENDED within 8 s)
import { connect } from "node:net";
import { release as osRelease } from "node:os";

const enc = new TextEncoder();
const FRAME = enc.encode("data: " + "ab ".repeat(10_000) + "\n\n"); // about 30 KB, like one posted event
type Step = { name: string; keepAliveHeader: boolean; abortListener: boolean; asyncWrapper: boolean; heartbeat: boolean; manyFrames: boolean; clientClose: boolean };
const base: Step = { name: "", keepAliveHeader: false, abortListener: false, asyncWrapper: false, heartbeat: false, manyFrames: false, clientClose: true };
const STEPS: Step[] = [
  { ...base, name: "0 plain close" },
  { ...base, name: "1 + connection: keep-alive and cache-control headers", keepAliveHeader: true },
  { ...base, name: "2 + abort listener on req.signal", keepAliveHeader: true, abortListener: true },
  { ...base, name: "3 + async fetch wrapper that sets a header", keepAliveHeader: true, abortListener: true, asyncWrapper: true },
  { ...base, name: "4 + heartbeat interval (skips the closed stream)", keepAliveHeader: true, abortListener: true, asyncWrapper: true, heartbeat: true },
  { ...base, name: "5 + 8 frames of 30 KB instead of two big ones", keepAliveHeader: true, abortListener: true, asyncWrapper: true, heartbeat: true, manyFrames: true },
  { ...base, name: "6 = 5 with a client that sends no Connection: close", keepAliveHeader: true, abortListener: true, asyncWrapper: true, heartbeat: true, manyFrames: true, clientClose: false },
];

async function run(st: Step): Promise<string> {
  let ctl!: ReadableStreamDefaultController<Uint8Array>; let closed = false;
  let hb: ReturnType<typeof setInterval> | undefined;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: 30,
    fetch: async (req, srv) => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          ctl = c;
          c.enqueue(enc.encode("retry: 5000\nevent: hello\ndata: {}\n\n"));
          setTimeout(() => {
            for (let i = 0; i < (st.manyFrames ? 8 : 2); i++) c.enqueue(st.manyFrames ? FRAME : new Uint8Array([...FRAME, ...FRAME, ...FRAME, ...FRAME]));
            c.enqueue(enc.encode('event: closed\ndata: {"reason":"probe"}\n\n'));
            closed = true; srv.timeout(req, 3);
            setTimeout(() => { try { c.close(); } catch { /* ended */ } }, 1500);
          }, 400);
        },
        cancel() { /* the client went */ },
      }, { highWaterMark: 262144, size: (x) => x?.byteLength ?? 1 });
      if (st.abortListener) req.signal.addEventListener("abort", () => { closed = true; }, { once: true });
      if (st.heartbeat) hb = setInterval(() => { if (!closed) { try { ctl.enqueue(enc.encode(": ping\n\n")); } catch { /* gone */ } } }, 100);
      const r = new Response(stream, { headers: st.keepAliveHeader ? { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } : { "content-type": "text/event-stream" } });
      if (st.asyncWrapper) { await Promise.resolve(); try { r.headers.set("x-content-type-options", "nosniff"); } catch { /* fixed */ } }
      return r;
    },
  });
  const t0 = Date.now();
  const result = await new Promise<string>((resolve) => {
    const s = connect({ host: "127.0.0.1", port: server.port });
    s.on("error", () => {});
    s.on("end", () => resolve(`ENDED after ${Date.now() - t0} ms`));
    s.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n${st.clientClose ? "Connection: close\r\n" : ""}\r\n`);
    setTimeout(() => { s.destroy(); resolve("NOT ENDED within 8 s"); }, 8000);
  });
  if (hb) clearInterval(hb);
  server.stop(true);
  return result;
}

console.log(`bun ${Bun.version} ${process.platform} ${osRelease()}`);
for (const st of STEPS) console.log(st.name.padEnd(56), await run(st));
