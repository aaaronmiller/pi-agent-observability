// The one place the events component's form meets the views' form. The events contract
// (producer_id, producer_epoch, seq, occurred_at as RFC 3339 text, machine_id, session_id, project_id, task_id) is the authority.
// Nothing else in the views names a contract field.
import type { StoreLike } from "../shell/context";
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

/** What the events read interface does not offer today (see the held rows H-29 to H-31 in tasks.md). */
export const HELD_QUESTIONS = ["events", "after", "gaps", "proposals", "reviews", "settings"] as const;

type Raw = { read(op: string, args?: Record<string, unknown>): Promise<unknown>; subscribe?(cb: (e: ContractEvent) => void): () => void };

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
      if (op === "gaps") return ((await raw.read("gaps")) as any[]).map((g) => ({ producer: g.producer_id, epoch: g.producer_epoch, from: g.from, to: g.to }));
      return raw.read(op, args);
    },
  };
  if (raw.subscribe) out.subscribe = (cb) => raw.subscribe!((e) => cb(adaptEvent(e)));
  return out;
}

/** The store of the real events component: only the questions its contract offers are asked of it. The others read unavailable, with the reason. */
export function contractStore(ask: (question: string, args?: Record<string, unknown>) => Promise<unknown>): StoreLike & { name: string } {
  return {
    name: "events",
    async read(op, args) {
      if ((HELD_QUESTIONS as readonly string[]).includes(op)) throw new Error(`the events read interface offers no ${op} question (held row in tasks.md)`);
      return ask(op, args);
    },
  };
}
