// Probe: which way of ending a server-sent-events response makes the client's socket end on this machine and Bun.
// Run: bun scripts/probe-stream-end.ts   (prints one line per variant: ENDED after N ms, or NOT ENDED within 8 s)
import { connect } from "node:net";

type Variant = "close" | "close-after-timeout" | "error" | "direct-end" | "direct-end-flush" | "close-no-big" | "timeout-only";
const VARIANTS: Variant[] = ["close", "close-after-timeout", "error", "direct-end", "direct-end-flush", "close-no-big", "timeout-only"];
const enc = new TextEncoder();
const BIG = enc.encode("data: " + "ab ".repeat(40_000) + "\n\n"); // about 120 KB frame, twice: about the 242 KB seen in the failing run

async function run(v: Variant): Promise<string> {
  let endNow: () => void = () => {};
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: 30,
    fetch(req) {
      const headers = { "content-type": "text/event-stream" };
      const finish = (end: () => void) => { setTimeout(() => { if (v !== "timeout-only") end(); }, 1500); };
      if (v.startsWith("direct")) {
        return new Response(new ReadableStream({
          type: "direct",
          async pull(c: any) {
            c.write(enc.encode("event: hello\n\n"));
            if (v !== "close-no-big") { c.write(BIG); c.write(BIG); }
            c.write(enc.encode("event: closed\n\n"));
            await c.flush();
            server.timeout(req, 3);
            await Bun.sleep(1500);
            if (v === "direct-end-flush") await c.flush();
            c.end();
          },
        } as any), { headers });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode("event: hello\n\n"));
          if (v !== "close-no-big") { c.enqueue(BIG); c.enqueue(BIG); }
          c.enqueue(enc.encode("event: closed\n\n"));
          if (v !== "close") server.timeout(req, 3);
          endNow = () => { try { if (v === "error") c.error(new Error("probe")); else c.close(); } catch { /* already ended */ } };
          finish(endNow);
        },
      }, { highWaterMark: 262144, size: (x) => x?.byteLength ?? 1 });
      return new Response(stream, { headers });
    },
  });
  const t0 = Date.now();
  const result = await new Promise<string>((resolve) => {
    const s = connect({ host: "127.0.0.1", port: server.port });
    s.on("error", () => {});
    s.on("end", () => resolve(`ENDED after ${Date.now() - t0} ms`));
    s.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`);
    setTimeout(() => { s.destroy(); resolve("NOT ENDED within 8 s"); }, 8000);
  });
  server.stop(true);
  return result;
}

console.log(`bun ${Bun.version} ${process.platform} ${require("node:os").release()}`);
for (const v of VARIANTS) console.log(v.padEnd(20), await run(v));
