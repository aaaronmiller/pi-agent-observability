// The one place the events component's form meets the views' form. The events contract
// (producer_id, producer_epoch, seq, occurred_at as RFC 3339 text, machine_id, session_id, project_id, task_id) is the authority.
// Nothing else in the views names a contract field.
import type { EventsWindow, StoreLike } from "../shell/context";
import type { Envelope } from "./events-stream";

export interface ContractEvent {
  envelope_version: string; producer_id: string; producer_epoch: number; seq: number; source: string; machine_id: string;
  occurred_at: string; kind: string; name: string; payload: Record<string, any>; rebuilt: boolean;
  harness?: string; session_id?: string; project_id?: string; task_id?: string; locator?: string; semconv_version?: string;
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** Contract form to the views' form. A time that is not RFC 3339 text makes the event unreadable; it is never read as zero. */
export function adaptEvent(e: ContractEvent): Envelope {
  if (typeof e.occurred_at !== "string" || !RFC3339.test(e.occurred_at) || Number.isNaN(Date.parse(e.occurred_at))) throw new Error("an event's occurred_at is not RFC 3339 text");
  return {
    producer: e.producer_id, epoch: e.producer_epoch, sequence: e.seq, kind: e.kind, name: e.name, time: Date.parse(e.occurred_at),
    machine: e.machine_id, harness: e.harness, session: e.session_id, project: e.project_id, task: e.task_id, payload: e.payload, locator: e.locator,
  };
}

/** What the events read interface does not offer today (see held row H-31 in tasks.md; H-29 closed 2026-12-04: `events`, `after` and `gaps` are offered). */
export const HELD_QUESTIONS = ["proposals", "reviews", "settings"] as const;

type Raw = { read(op: string, args?: Record<string, unknown>): Promise<unknown>; subscribe?(cb: (e: ContractEvent) => void): () => void; window?(): EventsWindow | null };

/** Wrap a raw store (contract form) as the views' store. */
export function adaptStore(raw: Raw): StoreLike & { name?: string } {
  const out: StoreLike & { name?: string } = {
    name: (raw as any).name ?? "events",
    async read(op, args) {
      if (op === "events") return ((await raw.read("events")) as ContractEvent[]).map(adaptEvent);
      if (op === "after") {
        const c = args as { producer: string; epoch: number; sequence: number };
        return ((await raw.read("after", { producer_id: c.producer, producer_epoch: c.epoch, seq: c.sequence })) as ContractEvent[]).map(adaptEvent);
      }
      // The contract names a gap's range missing_from and missing_to; `from` and `to` are read only when those are absent.
      if (op === "gaps") return ((await raw.read("gaps")) as any[]).map((g) => ({ producer: g.producer_id, epoch: g.producer_epoch, from: g.missing_from ?? g.from, to: g.missing_to ?? g.to }));
      return raw.read(op, args);
    },
  };
  if (raw.window) out.window = () => raw.window!();
  if (raw.subscribe) out.subscribe = (cb) => raw.subscribe!((e) => cb(adaptEvent(e)));
  return out;
}

/** The list an answer of the read interface carries under `key`. An answer that says its store is unavailable, or carries no such list, is an error with its reason; it is never read as an empty list. */
function listOf(body: unknown, key: "events" | "gaps", op: string): unknown[] {
  const b = body as { state?: unknown; reason?: unknown; events?: unknown; gaps?: unknown } | null;
  if (b === null || typeof b !== "object") throw new Error(`the events read interface answered ${op} with something that is not an answer`);
  if (b.state === "unavailable") throw new Error(`the events read interface answered ${op} as unavailable: ${typeof b.reason === "string" ? b.reason : "no reason given"}`);
  const list = b[key];
  if (!Array.isArray(list)) throw new Error(`the events read interface answered ${op} without its ${key} list`);
  return list;
}

/** The store of the real events component. `events`, `after` and `gaps` are asked of it in its own spelling (producer_id, producer_epoch, seq)
 *  and read through the one adapter above; the questions it does not offer read unavailable, with the reason. */
export function contractStore(ask: (question: string, args?: Record<string, unknown>) => Promise<unknown>): StoreLike & { name: string } {
  let last: EventsWindow | null = null;
  const raw: Raw = {
    name: "events",
    window: () => last,
    async read(op, args) {
      if ((HELD_QUESTIONS as readonly string[]).includes(op)) throw new Error(`the events read interface offers no ${op} question (held row in tasks.md)`);
      if (op === "events") last = null;
      const body = await ask(op, args);
      if (op === "events" || op === "after") {
        const list = listOf(body, "events", op);
        // an answer that says older events exist beyond its window is a window, not a failure; what it left out is kept for the page to say
        if (op === "events" && (body as { truncated?: unknown }).truncated === true) {
          const n = (body as { older_events?: unknown }).older_events;
          last = { shown: list.length, older: typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null };
        }
        return list;
      }
      if (op === "gaps") return listOf(body, "gaps", op);
      // any other question the owner offers is returned as answered, but an answer that says it is unavailable is an error with its reason
      const b = body as { state?: unknown; reason?: unknown } | null;
      if (b !== null && typeof b === "object" && b.state === "unavailable") throw new Error(`the events read interface answered ${op} as unavailable: ${typeof b.reason === "string" ? b.reason : "no reason given"}`);
      return body;
    },
  };
  return adaptStore(raw) as StoreLike & { name: string };
}
