import { test, expect } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.ts";
import { METRICS } from "../src/dashboard/metrics.ts";
import { sensorAlerts, sensorCounters } from "../src/dashboard/sensors.ts";

type Req = { endpoint?: string; origin?: "client" | "commons"; purpose?: string | null; ok?: 0 | 1 };

/** A database with one engine run and one client conversation; helpers add rows at given instants. */
function fresh() {
  const db: DatabaseSync = openDb(":memory:");
  db.prepare("insert into engine_runs(id, kind, command, started_at, version, git_sha, config_hash, price_json) values ('run', 'serve', null, '2026-11-01T00:00:00Z', '1', null, '', '{}')").run();
  db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_a', 'cv_a', 'other', '2026-11-01T00:00:00Z', '2026-11-30T00:00:00Z')").run();
  let seq = 0;
  let n = 0;
  const req = (at: string, r: Req = {}) => {
    const id = `req_${++n}`;
    db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream, duration_ms)
      values (?, 'cv_a', ?, ?, ?, ?, ?, 'm', 'm', 'p', 0, 1)`).run(id, ++seq, at, r.endpoint ?? "messages", r.origin ?? "client", r.purpose ?? null);
    db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values (?, 'run', ?, 'anthropic')").run(id, r.ok ?? 1);
    return seq;
  };
  const turn = (startedSeq: number) => db.prepare("insert into turns(id, conversation_id, idx, started_seq, status) values (?, 'cv_a', ?, ?, 'completed')").run(`turn_${startedSeq}`, startedSeq, startedSeq);
  const run = (at: string, returned: number) =>
    db.prepare(`insert into reflection_runs(id, conversation_id, at, from_turn, to_turn, turns, memories_returned, saved, unchanged, failed, parse_ok, attempts, model, ms)
      values (?, 'cv_a', ?, 1, 1, 1, ?, 0, 0, 0, 1, 1, 'm', 1)`).run(`ref_${++n}`, at, returned);
  const decision = (at: string, outcome: string) => db.prepare("insert into save_decisions(id, at, run_id, source, outcome) values (?, ?, 'run', 'reflection', ?)").run(`dec_${++n}`, at, outcome);
  const embedFailed = (at: string, cause?: string) =>
    db.prepare("insert into events(id, at, run_id, kind, code, owner, retry, message, json) values (?, ?, 'run', 'error', 'commons.embed_failed', 'commons', 'never', 'emb: failed', ?)")
      .run(`ev_${++n}`, at, cause ? JSON.stringify({ cause }) : null);
  const embeds = (at: string, calls: number, ok: number) => {
    for (let i = 0; i < calls; i++) req(at, { endpoint: "embeddings", origin: "commons", purpose: "embedding", ok: i < ok ? 1 : 0 });
  };
  return { db, req, turn, run, decision, embedFailed, embeds };
}

const NOW = new Date("2026-11-26T12:00:00Z"); // the last 24 h: from 2026-11-25T12:00Z
const IN = "2026-11-26T08:00:00Z";
const TZ = "Asia/Jerusalem"; // UTC+2 in November: local 2026-11-25 is [2026-11-24T22:00Z, 2026-11-25T22:00Z)

test("counts the five counters for a day", () => {
  const s = fresh();
  s.turn(s.req("2026-11-24T21:00:00Z")); // local 11-24: out
  s.turn(s.req("2026-11-24T23:00:00Z")); // local 11-25 01:00: in
  s.req("2026-11-25T09:00:00Z"); // a request of the open turn
  s.turn(s.req("2026-11-25T10:00:00Z"));
  s.turn(s.req("2026-11-25T22:30:00Z")); // local 11-26: out
  s.run("2026-11-25T11:00:00Z", 3);
  s.run("2026-11-25T12:00:00Z", 2);
  s.run("2026-11-26T11:00:00Z", 9); // out
  for (const o of ["created", "updated", "unchanged", "failed", "superseded"]) s.decision("2026-11-25T11:00:00Z", o);
  s.decision("2026-11-24T10:00:00Z", "created"); // out
  s.embeds("2026-11-25T11:00:00Z", 4, 3);
  s.embeds("2026-11-24T10:00:00Z", 2, 0); // out
  const day = sensorCounters(s.db, "2026-11-25", TZ);
  expect(day).toEqual({ turns_detected: 2, reflections_run: 2, candidates_extracted: 5, candidates_admitted: 2, embed_success_rate: 0.75 });
  // the five dashboard metrics read the same counts
  const r = { from: "2026-11-25", to: "2026-11-25", tz: TZ };
  expect(Object.fromEntries(Object.keys(day).map((k) => [k, METRICS[k]!(s.db, r).value]))).toEqual(day);
  // a day with nothing: zeros, and no embedding rate
  expect(sensorCounters(s.db, "2026-11-20", TZ)).toEqual({ turns_detected: 0, reflections_run: 0, candidates_extracted: 0, candidates_admitted: 0, embed_success_rate: null });
});

test("no_turns fires at 5 chat requests and 0 turns", () => {
  const s = fresh();
  for (let i = 0; i < 4; i++) s.req(IN);
  s.req("2026-11-25T11:00:00Z"); // older than 24 h
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
  s.req(IN, { endpoint: "chat_completions" }); // the fifth: both chat endpoints count
  expect(sensorAlerts(s.db, NOW)).toEqual([{ code: "sensor.no_turns", message: expect.stringContaining("5 client chat requests") }]);
  s.turn(s.req(IN)); // one turn opened: nothing
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
});

test("a quiet day raises nothing", () => {
  const s = fresh();
  for (let i = 0; i < 3; i++) s.req(IN);
  s.embeds(IN, 3, 0);
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
});

test("side calls do not count toward no_turns", () => {
  const s = fresh();
  for (let i = 0; i < 4; i++) s.req(IN);
  for (let i = 0; i < 4; i++) s.req(IN, { purpose: "side" });
  s.req(IN, { endpoint: "count_tokens" });
  s.req(IN, { origin: "commons", purpose: "reflection" });
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
});

test("embed_failing fires at 10 calls and 8 ok, not at 9 calls", () => {
  const s = fresh();
  s.embeds(IN, 9, 7);
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
  s.embeds(IN, 1, 1); // 10 calls, 8 ok: 80%
  s.embedFailed(IN, "upstream.http_401");
  s.embedFailed(IN, "upstream.http_401");
  s.embedFailed(IN, "upstream.timeout");
  s.embedFailed("2026-11-25T11:00:00Z", "upstream.timeout"); // older than 24 h
  s.embedFailed("2026-11-25T11:00:00Z", "upstream.timeout");
  const alerts = sensorAlerts(s.db, NOW);
  expect(alerts).toEqual([{ code: "sensor.embed_failing", message: expect.stringContaining("8 of 10") }]);
  expect(alerts[0]!.message).toContain("upstream.http_401"); // the most common error code: a dead key, not a slow provider
});

test("embed_failing: exactly 90% is not failing; a failure with no recorded cause names unknown", () => {
  const s = fresh();
  s.embeds(IN, 10, 9);
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
  s.embeds(IN, 1, 0); // 9 of 11
  s.embedFailed(IN); // an event written before the cause field
  expect(sensorAlerts(s.db, NOW)[0]!.message).toContain("unknown");
});
