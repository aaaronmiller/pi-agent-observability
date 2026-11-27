import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProducerState } from "../adapters/shared/producer-state";

const roots: string[] = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "obs-ps-")); roots.push(d); return join(d, "state"); };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

describe("producer state", () => {
  test("the state folder is mode 0700 and the file mode 0600", () => {
    const dir = fresh();
    const ps = new ProducerState(dir);
    ps.start("producer-a");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "producers.json")).mode & 0o777).toBe(0o600);
  });

  test("each start raises the epoch by one", () => {
    const dir = fresh();
    expect(new ProducerState(dir).start("producer-a")).toBe(1);
    expect(new ProducerState(dir).start("producer-a")).toBe(2);
    expect(new ProducerState(dir).start("producer-b")).toBe(1);
  });

  test("the sequence rises by one per event and is written before the event is buffered", () => {
    const dir = fresh();
    const ps = new ProducerState(dir);
    ps.start("producer-a");
    const a = ps.next("producer-a");
    const b = ps.next("producer-a");
    expect(b).toBe(a + 1);
    // a second reader of the same folder, with no shared memory, already sees both numbers used
    expect(new ProducerState(dir).peekNext("producer-a")).toBe(b + 1);
  });

  test("a crash after reserving a number never reuses it", () => {
    const dir = fresh();
    const first = new ProducerState(dir);
    first.start("producer-a");
    const reserved = first.next("producer-a");
    // the process dies here: nothing else is saved, no event is sent
    const second = new ProducerState(dir);
    second.start("producer-a");
    expect(second.next("producer-a")).toBeGreaterThan(reserved);
  });

  test("two short-lived processes in a row continue one sequence", () => {
    const dir = fresh();
    const seen: number[] = [];
    for (let i = 0; i < 3; i++) {
      const ps = new ProducerState(dir);
      ps.start("producer-a");
      seen.push(ps.next("producer-a"), ps.next("producer-a"));
    }
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBe(seen[i - 1] + 1);
  });

  test("a producer name that is not plain text is refused", () => {
    const ps = new ProducerState(fresh());
    expect(() => ps.start("../escape")).toThrow();
    expect(() => ps.start("")).toThrow();
  });

  test("a state folder that is a link is refused", () => {
    const d = fresh();
    mkdirSync(d.replace(/state$/, "real"), { recursive: true });
    symlinkSync(d.replace(/state$/, "real"), d);
    expect(() => new ProducerState(d).start("producer-a")).toThrow();
  });

  test("a state file that is a link is refused", () => {
    const dir = fresh();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "elsewhere.json"), "{}");
    symlinkSync(join(dir, "elsewhere.json"), join(dir, "producers.json"));
    expect(() => new ProducerState(dir).start("producer-a")).toThrow();
  });

  test("a damaged state file is refused, not reset to zero", () => {
    const dir = fresh();
    const ps = new ProducerState(dir);
    ps.start("producer-a");
    writeFileSync(join(dir, "producers.json"), "{not json", { mode: 0o600 });
    expect(() => new ProducerState(dir).start("producer-a")).toThrow();
  });
});
