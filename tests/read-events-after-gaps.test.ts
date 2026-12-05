import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventStore, type EventStore } from "../apps/observability/db";
import { ingestBatch } from "../apps/observability/intake";
import { createReadService, READ_INTERFACE_VERSION } from "../apps/observability/read-interface/service";
import { runReadCommand } from "../apps/observability/read-interface/command";
import { ENVELOPE_VERSION, validateEvent } from "../shared/envelope";
import { adaptEvent, adaptStore } from "./fixtures/consumers/views/readers/events-adapter";

const secrets = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/secrets.json"), "utf8"));
const READ_ONLY_TOKEN = "readonly-token-1234567890";
const NOW = Date.parse("2026-11-27T10:10:00.000Z");

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const storePath = () => {
  const d = mkdtempSync(join(tmpdir(), "obs-eag-"));
  roots.push(d);
  return join(d, "state", "events.sqlite");
};
const fresh = () => openEventStore(storePath());

const ev = (o: Record<string, unknown>) => ({
  envelope_version: ENVELOPE_VERSION,
  producer_id: "producer-a",
  producer_epoch: 1,
  seq: 1,
  source: "harness-a",
  machine_id: "machine-a",
  occurred_at: "2026-11-27T10:00:00.000Z",
  kind: "discovery",
  name: "heartbeat",
  payload: {},
  ...o,
});

const svc = (store: () => EventStore) =>
  createReadService({ store, token: secrets.token, readOnlyTokens: [READ_ONLY_TOKEN], now: () => NOW });

const req = (
  s: ReturnType<typeof svc>,
  path: string,
  headers: Record<string, string> = { Authorization: `Bearer ${secrets.token}`, Host: "127.0.0.1:43190" },
  method = "GET",
) => s.handle(new Request(`http://127.0.0.1:43190${path}`, { method, headers }));

describe("/read/events", () => {
  test("returns all stored events in byTime order matching ContractEvent shape and views adapter", async () => {
    const s = fresh();
    ingestBatch(s, [
      ev({
        producer_id: "producer-b",
        producer_epoch: 1,
        seq: 1,
        occurred_at: "2026-11-27T10:00:02.000Z",
        kind: "gate",
        name: "session.end",
        session_id: "session-1",
        project_id: "proj-1",
        task_id: "task-1",
        harness: "pi",
        locator: "pi:session-1#2",
        semconv_version: "1.0",
        payload: { status: "done" },
        rebuilt: true,
      }),
      ev({
        producer_id: "producer-a",
        producer_epoch: 1,
        seq: 1,
        occurred_at: "2026-11-27T10:00:02.000Z",
        kind: "discovery",
        name: "session.start",
        session_id: "session-1",
        payload: { model: "model-a" },
      }),
      // Clock steps backward within producer-a, but seq 2 still follows seq 1.
      ev({
        producer_id: "producer-a",
        producer_epoch: 1,
        seq: 2,
        occurred_at: "2026-11-27T10:00:01.000Z",
        kind: "steering",
        name: "heartbeat",
        session_id: "session-1",
        payload: { step: 2 },
      }),
    ], { now: () => "2026-11-27T10:00:05.000Z" });

    const r = await req(svc(() => s), "/read/events");
    expect(r.status).toBe(200);
    const body: any = await r.json();
    expect(body.interface_version).toBe(READ_INTERFACE_VERSION);
    expect(body.question).toBe("events");
    expect(body.answered_at).toBe(new Date(NOW).toISOString());
    expect(body.events).toHaveLength(3);

    // producer-a seq 1 (session.start) ties with producer-b seq 1 (session.end) at 10:00:02, so session.start goes first;
    // next producer-a head is seq 2 at 10:00:01, which precedes producer-b seq 1 at 10:00:02.
    expect(body.events.map((e: any) => `${e.producer_id}:${e.producer_epoch}:${e.seq}:${e.name}`)).toEqual([
      "producer-a:1:1:session.start",
      "producer-a:1:2:heartbeat",
      "producer-b:1:1:session.end",
    ]);

    // Every returned event strictly satisfies ContractEvent / envelope schema (no received_at leak).
    for (const e of body.events) {
      expect("received_at" in e).toBe(false);
      expect(validateEvent(e).ok).toBe(true);
      const adapted = adaptEvent(e);
      expect(Number.isFinite(adapted.time)).toBe(true);
    }

    // Optional fields preserved when set, omitted when absent.
    const first = body.events[0];
    expect(first.session_id).toBe("session-1");
    expect("project_id" in first).toBe(false);
    expect("locator" in first).toBe(false);
    expect(first.rebuilt).toBe(false);

    const last = body.events[2];
    expect(last).toMatchObject({
      envelope_version: ENVELOPE_VERSION,
      producer_id: "producer-b",
      producer_epoch: 1,
      seq: 1,
      source: "harness-a",
      machine_id: "machine-a",
      occurred_at: "2026-11-27T10:00:02.000Z",
      kind: "gate",
      name: "session.end",
      harness: "pi",
      session_id: "session-1",
      project_id: "proj-1",
      task_id: "task-1",
      locator: "pi:session-1#2",
      semconv_version: "1.0",
      payload: { status: "done" },
      rebuilt: true,
    });
  });

  test("supports optional producer_id, session, kind, and limit filters, and rejects invalid limit", async () => {
    const s = fresh();
    ingestBatch(s, [
      ev({ producer_id: "p1", seq: 1, session_id: "s1", kind: "discovery", occurred_at: "2026-11-27T10:00:01.000Z" }),
      ev({ producer_id: "p1", seq: 2, session_id: "s2", kind: "gate", occurred_at: "2026-11-27T10:00:02.000Z" }),
      ev({ producer_id: "p2", seq: 1, session_id: "s1", kind: "discovery", occurred_at: "2026-11-27T10:00:03.000Z" }),
      ev({ producer_id: "p2", seq: 2, session_id: "s1", kind: "risk", occurred_at: "2026-11-27T10:00:04.000Z" }),
    ], { now: () => "2026-11-27T10:00:05.000Z" });
    const service = svc(() => s);

    const byProducer: any = await (await req(service, "/read/events?producer_id=p2")).json();
    expect(byProducer.events.map((e: any) => `${e.producer_id}:${e.seq}`)).toEqual(["p2:1", "p2:2"]);

    const bySession: any = await (await req(service, "/read/events?session=s1")).json();
    expect(bySession.events.map((e: any) => `${e.producer_id}:${e.seq}`)).toEqual(["p1:1", "p2:1", "p2:2"]);

    const byKind: any = await (await req(service, "/read/events?kind=discovery")).json();
    expect(byKind.events.map((e: any) => `${e.producer_id}:${e.seq}`)).toEqual(["p1:1", "p2:1"]);

    const limited: any = await (await req(service, "/read/events?session=s1&limit=2")).json();
    expect(limited.events.map((e: any) => `${e.producer_id}:${e.seq}`)).toEqual(["p1:1", "p2:1"]);

    for (const bad of ["0", "-1", "abc", "1.5", ""]) {
      const r = await req(service, `/read/events?limit=${encodeURIComponent(bad)}`);
      expect(r.status).toBe(400);
      const j: any = await r.json();
      expect(typeof j.error).toBe("string");
    }
  });

  test("redacts secrets in events even if inserted directly into the store without intake redaction", async () => {
    const s = fresh();
    const fakeKey = "sk-fixturesecretvalue1234567890";
    s.insert({
      envelope_version: ENVELOPE_VERSION,
      producer_id: "producer-a",
      producer_epoch: 1,
      seq: 1,
      source: "harness-a",
      machine_id: "machine-a",
      occurred_at: "2026-11-27T10:00:01.000Z",
      kind: "discovery",
      name: "note",
      payload: {
        api_key: "super-secret-val",
        message: `Authorization: Bearer ${fakeKey}`,
        home: "/home/user/private-repo",
      },
      rebuilt: false,
    }, "2026-11-27T10:00:02.000Z");

    const text = await (await req(svc(() => s), "/read/events")).text();
    expect(text).not.toContain(fakeKey);
    expect(text).not.toContain("super-secret-val");
    expect(text).not.toContain("/home/user/");
    const parsed = JSON.parse(text);
    expect(parsed.events[0].payload.api_key).toBe("[redacted]");
    expect(parsed.events[0].payload.home).toBe("<home>/private-repo");
  });
});

describe("/read/after", () => {
  test("catches up strictly after (producer_id, producer_epoch, seq) with no duplicates and handles epoch rollover", async () => {
    const s = fresh();
    const batch = [
      ev({ producer_id: "p1", producer_epoch: 1, seq: 1, occurred_at: "2026-11-27T10:00:01.000Z", name: "e1" }),
      ev({ producer_id: "p1", producer_epoch: 1, seq: 2, occurred_at: "2026-11-27T10:00:02.000Z", name: "e2" }),
      // Duplicate resend of (p1, 1, 2) must be ignored and never produce duplicates.
      ev({ producer_id: "p1", producer_epoch: 1, seq: 2, occurred_at: "2026-11-27T10:00:02.000Z", name: "e2" }),
      ev({ producer_id: "p1", producer_epoch: 1, seq: 3, occurred_at: "2026-11-27T10:00:00.500Z", name: "e3-clock-back" }),
      // Epoch rollover starting at seq 0.
      ev({ producer_id: "p1", producer_epoch: 2, seq: 0, occurred_at: "2026-11-27T10:00:04.000Z", name: "e2-0" }),
      ev({ producer_id: "p1", producer_epoch: 2, seq: 1, occurred_at: "2026-11-27T10:00:05.000Z", name: "e2-1" }),
      // Different producer must not appear.
      ev({ producer_id: "p2", producer_epoch: 1, seq: 5, occurred_at: "2026-11-27T10:00:06.000Z", name: "other" }),
    ];
    ingestBatch(s, batch, { now: () => "2026-11-27T10:00:07.000Z" });
    const service = svc(() => s);

    // Strictly after (p1, 1, 2): gets (1, 3), (2, 0), (2, 1) in (producer_epoch, seq) order.
    const r1 = await req(service, "/read/after?producer_id=p1&producer_epoch=1&seq=2");
    expect(r1.status).toBe(200);
    const j1: any = await r1.json();
    expect(j1.interface_version).toBe(READ_INTERFACE_VERSION);
    expect(j1.question).toBe("after");
    expect(j1.answered_at).toBe(new Date(NOW).toISOString());
    expect(j1.events.map((e: any) => `${e.producer_epoch}:${e.seq}:${e.name}`)).toEqual([
      "1:3:e3-clock-back",
      "2:0:e2-0",
      "2:1:e2-1",
    ]);

    // After (p1, 2, 0): only (2, 1).
    const j2: any = await (await req(service, "/read/after?producer_id=p1&producer_epoch=2&seq=0")).json();
    expect(j2.events.map((e: any) => `${e.producer_epoch}:${e.seq}`)).toEqual(["2:1"]);

    // After latest (p1, 2, 1): empty list, caught up.
    const j3: any = await (await req(service, "/read/after?producer_id=p1&producer_epoch=2&seq=1")).json();
    expect(j3.events).toEqual([]);

    // Cursor at (p1, 0, 0) gets all epoch >= 1 events.
    const j4: any = await (await req(service, "/read/after?producer_id=p1&producer_epoch=0&seq=0")).json();
    expect(j4.events.map((e: any) => `${e.producer_epoch}:${e.seq}`)).toEqual(["1:1", "1:2", "1:3", "2:0", "2:1"]);

    // Optional limit caps results cleanly.
    const j5: any = await (await req(service, "/read/after?producer_id=p1&producer_epoch=1&seq=1&limit=2")).json();
    expect(j5.events.map((e: any) => `${e.producer_epoch}:${e.seq}`)).toEqual(["1:2", "1:3"]);

    // Compatible with views adaptStore("after", ...).
    const adapted = adaptStore({
      read: async (op, args) => {
        const qs = new URLSearchParams(Object.entries(args ?? {}).map(([k, v]) => [k, String(v)])).toString();
        const res: any = await (await req(service, `/read/${op}${qs ? `?${qs}` : ""}`)).json();
        return res.events;
      },
    });
    const caughtUp = (await adapted.read("after", { producer: "p1", epoch: 1, sequence: 2 })) as any[];
    expect(caughtUp.map((e) => `${e.producer}/${e.epoch}/${e.sequence}`)).toEqual(["p1/1/3", "p1/2/0", "p1/2/1"]);
  });

  test("rejects missing or invalid cursor parameters with HTTP 400 and never echoes untrusted values", async () => {
    const s = fresh();
    const service = svc(() => s);
    const secretLike = "sk-untrustedparamsecret123456";
    const badPaths = [
      "/read/after",
      "/read/after?producer_id=&producer_epoch=1&seq=1",
      "/read/after?producer_id=p1&seq=1",
      "/read/after?producer_id=p1&producer_epoch=1",
      `/read/after?producer_id=p1&producer_epoch=${secretLike}&seq=1`,
      "/read/after?producer_id=p1&producer_epoch=-1&seq=1",
      "/read/after?producer_id=p1&producer_epoch=1.5&seq=1",
      "/read/after?producer_id=p1&producer_epoch=1&seq=abc",
      "/read/after?producer_id=p1&producer_epoch=1&seq=-2",
      "/read/after?producer_id=p1&producer_epoch=1&seq=2.7",
      "/read/after?producer_id=p1&producer_epoch=1&seq=999999999999999999999",
      "/read/after?producer_id=p1&producer_epoch=1&seq=0&limit=0",
      "/read/after?producer_id=p1&producer_epoch=1&seq=0&limit=bad",
    ];
    for (const p of badPaths) {
      const r = await req(service, p);
      expect(r.status, p).toBe(400);
      const text = await r.text();
      expect(text).not.toContain(secretLike);
      const j = JSON.parse(text);
      expect(typeof j.error).toBe("string");
      expect(j.error.length).toBeGreaterThan(0);
    }
  });
});

describe("/read/gaps", () => {
  test("reports exact open missing sequence ranges with { producer_id, producer_epoch, from, to } and existing gap fields", async () => {
    const s = fresh();
    // Producer A: missing 3..12, then 3..10 arrive -> open gap shrinks to 11..12.
    ingestBatch(s, [1, 2, 13].map((seq) => ev({ producer_id: "p1", producer_epoch: 1, seq })), { now: () => "2026-11-27T10:01:00.000Z" });
    ingestBatch(s, [3, 4, 5, 6, 7, 8, 9, 10].map((seq) => ev({ producer_id: "p1", producer_epoch: 1, seq })), { now: () => "2026-11-27T10:02:00.000Z" });
    // Producer B: out of order [1, 3, 2] -> disorder only, nothing missing.
    ingestBatch(s, [1, 3, 2].map((seq) => ev({ producer_id: "p2", producer_epoch: 1, seq })), { now: () => "2026-11-27T10:02:30.000Z" });
    // Producer C: missing 2..4, and epoch rollover to epoch 2 is NOT a gap.
    ingestBatch(s, [1, 5].map((seq) => ev({ producer_id: "p3", producer_epoch: 1, seq })), { now: () => "2026-11-27T10:03:00.000Z" });
    ingestBatch(s, [1, 2].map((seq) => ev({ producer_id: "p3", producer_epoch: 2, seq })), { now: () => "2026-11-27T10:03:30.000Z" });

    const service = svc(() => s);
    const r = await req(service, "/read/gaps");
    expect(r.status).toBe(200);
    const body: any = await r.json();
    expect(body.interface_version).toBe(READ_INTERFACE_VERSION);
    expect(body.question).toBe("gaps");
    expect(body.answered_at).toBe(new Date(NOW).toISOString());
    expect(body.gaps).toHaveLength(2);
    expect(body.gaps[0]).toMatchObject({
      producer_id: "p1",
      producer_epoch: 1,
      from: 11,
      to: 12,
      missing_from: 11,
      missing_to: 12,
      disorder: false,
      recovered_from: 3,
      recovered_to: 10,
      found_at: "2026-11-27T10:01:00.000Z",
    });
    expect(body.gaps[1]).toMatchObject({
      producer_id: "p3",
      producer_epoch: 1,
      from: 2,
      to: 4,
      missing_from: 2,
      missing_to: 4,
      disorder: false,
      recovered_from: null,
      recovered_to: null,
      found_at: "2026-11-27T10:03:00.000Z",
    });

    // Optional producer_id filter works.
    const onlyP3: any = await (await req(service, "/read/gaps?producer_id=p3")).json();
    expect(onlyP3.gaps).toHaveLength(1);
    expect(onlyP3.gaps[0]).toMatchObject({ producer_id: "p3", from: 2, to: 4 });

    // Compatible with views adaptStore("gaps").
    const adapted = adaptStore({
      read: async (op) => {
        const res: any = await (await req(service, `/read/${op}`)).json();
        return res.gaps;
      },
    });
    expect(await adapted.read("gaps")).toEqual([
      { producer: "p1", epoch: 1, from: 11, to: 12 },
      { producer: "p3", epoch: 1, from: 2, to: 4 },
    ]);
  });
});

describe("access controls and unavailable store for events, after, gaps", () => {
  const paths = [
    "/read/events",
    "/read/after?producer_id=producer-a&producer_epoch=1&seq=0",
    "/read/gaps",
  ];

  test("enforces Authorization header, read-only tokens, no token in URL, loopback Host, and GET only", async () => {
    const s = fresh();
    const service = svc(() => s);
    for (const p of paths) {
      expect((await req(service, p, { Host: "127.0.0.1:43190" })).status, p).toBe(401);
      expect((await req(service, p, { Authorization: "Bearer wrong-token", Host: "127.0.0.1:43190" })).status, p).toBe(401);
      expect((await req(service, p, { Authorization: `Bearer ${READ_ONLY_TOKEN}`, Host: "127.0.0.1:43190" })).status, p).toBe(200);
      const sep = p.includes("?") ? "&" : "?";
      expect((await req(service, `${p}${sep}token=${secrets.token}`)).status, p).toBe(400);
      expect((await req(service, p, { Authorization: `Bearer ${secrets.token}`, Host: "evil.example" })).status, p).toBe(403);
      expect((await req(service, p, { Authorization: `Bearer ${secrets.token}`, Host: "127.0.0.1:43190" }, "POST")).status, p).toBe(405);
    }
  });

  test("returns state: unavailable with reason when store cannot be read, never empty events or gaps", async () => {
    const offline = svc(() => { throw new Error("store offline"); });
    for (const p of paths) {
      const r = await req(offline, p);
      expect(r.status, p).toBe(200);
      const j: any = await r.json();
      expect(j.interface_version).toBe(READ_INTERFACE_VERSION);
      expect(j.state).toBe("unavailable");
      expect(j.reason).toContain("store");
      expect("events" in j).toBe(false);
      expect("gaps" in j).toBe(false);
    }
  });
});

describe("CLI read command for events, after, gaps", () => {
  function seededPath() {
    const p = storePath();
    const s = openEventStore(p);
    ingestBatch(s, [
      ev({ producer_id: "p1", producer_epoch: 1, seq: 1, session_id: "s1", kind: "discovery", occurred_at: "2026-11-27T10:00:01.000Z" }),
      ev({ producer_id: "p1", producer_epoch: 1, seq: 4, session_id: "s1", kind: "gate", occurred_at: "2026-11-27T10:00:04.000Z" }),
      ev({ producer_id: "p1", producer_epoch: 2, seq: 0, session_id: "s2", kind: "discovery", occurred_at: "2026-11-27T10:00:05.000Z" }),
    ], { now: () => "2026-11-27T10:00:06.000Z" });
    s.close();
    return p;
  }

  test("matches service output for events, after, and gaps, and never leaks tokens", async () => {
    const path = seededPath();
    const store = openEventStore(path);
    const service = svc(() => store);
    try {
      const evCli = await runReadCommand(["events", "--producer_id", "p1", "--kind", "discovery", "--limit", "1", "--store", path], { now: () => NOW, env: { OBS_AUTH_TOKEN: secrets.token } });
      expect(evCli.code).toBe(0);
      expect(evCli.stdout).not.toContain(secrets.token);
      const evHttp = await (await req(service, "/read/events?producer_id=p1&kind=discovery&limit=1")).json();
      expect(JSON.parse(evCli.stdout)).toEqual(evHttp);

      const afterCli = await runReadCommand(["after", "--producer_id", "p1", "--producer_epoch", "1", "--seq", "1", "--store", path], { now: () => NOW });
      expect(afterCli.code).toBe(0);
      const afterHttp = await (await req(service, "/read/after?producer_id=p1&producer_epoch=1&seq=1")).json();
      expect(JSON.parse(afterCli.stdout)).toEqual(afterHttp);

      // Kebab-case flags and seq=0 work cleanly too.
      const afterKebab = await runReadCommand(["after", "--producer-id", "p1", "--producer-epoch", "1", "--seq", "0", "--store", path], { now: () => NOW });
      expect(afterKebab.code).toBe(0);
      expect(JSON.parse(afterKebab.stdout).events.map((e: any) => `${e.producer_epoch}:${e.seq}`)).toEqual(["1:1", "1:4", "2:0"]);

      const gapsCli = await runReadCommand(["gaps", "--store", path], { now: () => NOW });
      expect(gapsCli.code).toBe(0);
      const gapsHttp = await (await req(service, "/read/gaps")).json();
      expect(JSON.parse(gapsCli.stdout)).toEqual(gapsHttp);
      expect(JSON.parse(gapsCli.stdout).gaps[0]).toMatchObject({ producer_id: "p1", producer_epoch: 1, from: 2, to: 3 });
    } finally {
      store.close();
    }
  });

  test("CLI returns exit 2 on invalid cursor for after and exit 3 when store is unreachable", async () => {
    const path = seededPath();
    const badAfter = await runReadCommand(["after", "--producer_id", "p1", "--store", path], { now: () => NOW });
    expect(badAfter.code).toBe(2);
    expect(JSON.parse(badAfter.stdout).error).toContain("producer_epoch");

    for (const args of [
      ["events", "--store", "/nonexistent-folder/events.sqlite"],
      ["after", "--producer_id", "p1", "--producer_epoch", "1", "--seq", "0", "--store", "/nonexistent-folder/events.sqlite"],
      ["gaps", "--store", "/nonexistent-folder/events.sqlite"],
    ]) {
      const out = await runReadCommand(args, { now: () => NOW });
      expect(out.code, args.join(" ")).toBe(3);
      expect(JSON.parse(out.stdout)).toMatchObject({ state: "unavailable" });
    }
  });
});
