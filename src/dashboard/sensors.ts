import type { DatabaseSync } from "node:sqlite";
import { addDays, dayStart } from "./spend.ts";

/** Memory Stage 1 §5: the memory pipeline's five counters for one local day. */
export type SensorCounters = { turns_detected: number; reflections_run: number; candidates_extracted: number; candidates_admitted: number; embed_success_rate: number | null };
export type SensorAlert = { code: "sensor.no_turns" | "sensor.embed_failing"; message: string };

/** Everything the counters and the alerts are made of, for one window [fromIso, toIso). The five metrics read it too (metrics.ts). */
export type SensorCounts = {
  chat_requests: number; // client requests to a chat endpoint, side calls and count_tokens left out
  turns_detected: number; reflections_run: number; candidates_extracted: number; candidates_admitted: number;
  embed_calls: number; embed_ok: number;
};

/** The no_turns and embed_failing thresholds (plan, Global Constraints). */
export const NO_TURNS_MIN_REQUESTS = 5;
export const EMBED_MIN_CALLS = 10;
export const EMBED_MIN_SUCCESS = 0.9;
const DAY_MS = 86_400_000;

/** Every read goes through a covering index on `requests` (requests_window) and never a body column (dashboard rule 1). */
export function sensorCounts(db: DatabaseSync, fromIso: string, toIso: string): SensorCounts {
  const one = (sql: string) => db.prepare(sql).get(fromIso, toIso) as Record<string, number | null>;
  const chat = one(`select count(*) as n from requests r where r.at >= ? and r.at < ? and r.origin = 'client' and r.purpose is null and r.endpoint in ('messages', 'chat_completions')`);
  // a turn started in the window: its first request's time (turns have no time of their own)
  const turns = one("select count(*) as n from requests r join turns t on t.conversation_id = r.conversation_id and t.started_seq = r.seq where r.at >= ? and r.at < ?");
  const runs = one("select count(*) as n, coalesce(sum(memories_returned), 0) as returned from reflection_runs where at >= ? and at < ?");
  const admitted = one("select count(*) as n from save_decisions where at >= ? and at < ? and outcome in ('created', 'updated')");
  const embeds = one("select count(*) as n, coalesce(sum(m.ok), 0) as ok from requests r join request_meta m on m.request_id = r.id where r.at >= ? and r.at < ? and r.endpoint = 'embeddings'");
  return {
    chat_requests: chat.n!, turns_detected: turns.n!, reflections_run: runs.n!, candidates_extracted: runs.returned!, candidates_admitted: admitted.n!,
    embed_calls: embeds.n!, embed_ok: embeds.ok!,
  };
}

export const countersOf = (c: SensorCounts): SensorCounters => ({
  turns_detected: c.turns_detected, reflections_run: c.reflections_run, candidates_extracted: c.candidates_extracted, candidates_admitted: c.candidates_admitted,
  embed_success_rate: c.embed_calls ? c.embed_ok / c.embed_calls : null,
});

/** The five counters for local `day` in `tz`. */
export function sensorCounters(db: DatabaseSync, day: string, tz: string): SensorCounters {
  return countersOf(sensorCounts(db, dayStart(day, tz), dayStart(addDays(day, 1), tz)));
}

/** The most common `cause` of the window's commons.embed_failed events (llm.ts embed), "unknown" when none recorded one. */
function topEmbedCause(db: DatabaseSync, fromIso: string, toIso: string): string {
  const row = db.prepare(`select coalesce(json_extract(json, '$.cause'), 'unknown') as cause, count(*) as n from events
      where code = 'commons.embed_failed' and at >= ? and at < ? group by cause order by n desc, cause limit 1`).get(fromIso, toIso) as { cause: string } | undefined;
  return row?.cause ?? "unknown";
}

/** The open alerts over the 24 h before `now` (spec §5). A quiet day (fewer requests or calls than the minimum) raises nothing. */
export function sensorAlerts(db: DatabaseSync, now: Date): SensorAlert[] {
  const toIso = now.toISOString();
  const fromIso = new Date(now.getTime() - DAY_MS).toISOString();
  const c = sensorCounts(db, fromIso, toIso);
  const alerts: SensorAlert[] = [];
  if (c.chat_requests >= NO_TURNS_MIN_REQUESTS && c.turns_detected === 0)
    alerts.push({ code: "sensor.no_turns", message: `No turn opened in the last 24 h for ${c.chat_requests} client chat requests: memory will reflect nothing from them.` });
  if (c.embed_calls >= EMBED_MIN_CALLS && c.embed_ok / c.embed_calls < EMBED_MIN_SUCCESS)
    alerts.push({
      code: "sensor.embed_failing",
      message: `Embeddings failing: ${c.embed_ok} of ${c.embed_calls} calls ok in the last 24 h (${Math.round((100 * c.embed_ok) / c.embed_calls)}%); most common error ${topEmbedCause(db, fromIso, toIso)}.`,
    });
  return alerts;
}
