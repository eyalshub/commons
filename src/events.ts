import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TypedError } from "./record.ts";

export type EventKind = "error" | "refusal" | "maintenance" | "auth" | "dashboard.timing" | "dashboard.slow_query" | "reflection" | "discovery" | "fallback" | "hook" | "tool" | "route" | "sensor"; // sensor: memory Stage 1c alerts (dashboard/sensors.ts)
export type EventInput = {
  kind: EventKind;
  code?: string;
  owner?: string;
  retry?: string;
  message?: string;
  conversationId?: string;
  requestId?: string;
  refId?: string;
  json?: unknown;
};
export const EVENT_CAP_PER_HOUR = 100;
export type EventSink = {
  event(e: EventInput): void;
  log(e: TypedError, ids?: { conversationId?: string; requestId?: string }): void;
};

const INSERT = `insert into events(id, at, run_id, kind, code, owner, retry, message, conversation_id, request_id, ref_id, json)
  values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * The one sink for everything the engine decides outside a request row: `events` rows, masked, at most `cap` per code per UTC hour
 * (the first drop inserts one "events.capped" row, later drops raise its count). Never throws: a failed insert goes to stderr.
 */
export function eventSink(
  db: DatabaseSync,
  runId: string,
  mask: (t: string) => string,
  opts: { cap?: number; stderr?: (line: string) => void; now?: () => Date } = {},
): EventSink {
  const { cap = EVENT_CAP_PER_HOUR, stderr = (line: string) => console.error(line), now = () => new Date() } = opts;
  let hour = "";
  const counts = new Map<string, number>(); // code → events seen this hour
  const capped = new Map<string, string>(); // code → its events.capped row this hour
  const insert = (at: string, e: EventInput): string => {
    const id = `ev_${randomBytes(8).toString("hex")}`;
    const text = (v: string | undefined) => (v === undefined ? null : mask(v));
    db.prepare(INSERT).run(
      id, at, runId, e.kind, e.code ?? null, e.owner ?? null, e.retry ?? null, text(e.message),
      e.conversationId ?? null, e.requestId ?? null, e.refId ?? null, e.json === undefined ? null : mask(JSON.stringify(e.json)),
    );
    return id;
  };
  const event = (e: EventInput) => {
    try {
      const at = now().toISOString();
      if (at.slice(0, 13) !== hour) {
        hour = at.slice(0, 13);
        counts.clear();
        capped.clear();
      }
      const code = e.code ?? e.kind;
      const n = (counts.get(code) ?? 0) + 1;
      counts.set(code, n);
      if (n <= cap) return void insert(at, e);
      const json = JSON.stringify({ code, dropped: n - cap });
      const id = capped.get(code);
      if (id) db.prepare("update events set json = ? where id = ?").run(json, id);
      else capped.set(code, insert(at, { kind: e.kind, code: "events.capped", json: { code, dropped: 1 } }));
    } catch (err) {
      stderr(JSON.stringify({ code: "events.write_failed", owner: "commons", retry: "unknown", message: err instanceof Error ? err.message : String(err), event: { kind: e.kind, code: e.code } }));
    }
  };
  return {
    event,
    log(e, ids = {}) {
      stderr(JSON.stringify(e)); // the line every caller printed before M6
      const { code, owner, retry, message, ...rest } = e;
      event({ kind: "error", code, owner, retry, message, ...ids, ...(Object.keys(rest).length ? { json: rest } : {}) });
    },
  };
}
