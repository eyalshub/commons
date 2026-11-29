import { test, expect } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { migrateTo, openDb, SCHEMA_VERSION } from "../src/db.ts";
import { addRunPrice, backfill, BACKFILL_KIND_SQL, configHash, LEGACY_RUN, priceSnapshot, startRun } from "../src/runs.ts";
import { RecordStore } from "../src/record.ts";
import type { Config } from "../src/config.ts";

type Obj = Record<string, any>;

const TABLES = ["schema_version", "engine_runs", "events", "request_meta", "conversation_meta", "memory_audit_meta", "context_items", "save_decisions", "reflection_run_meta", "annotations", "eval_runs", "eval_results"];
const INDEXES = ["requests_metrics", "events_kind_at", "events_code_at", "context_items_memory", "save_decisions_memory", "memory_audit_memory_at", "annotations_target"];

const file = () => join(mkdtempSync(join(tmpdir(), "commons-runs-")), "commons.db");

const config = (over: Partial<Config> = {}): Config => ({
  port: 0,
  data_dir: ".",
  providers: { anthropic: { kind: "anthropic", key: "sk-ant-one" }, openai: { kind: "openai", key: "sk-oa-one", url: "http://x/v1" } },
  models: [
    { name: "claude-sonnet-4-5", provider: "anthropic", tier: "code", price: { in: 3, out: 15, cache_read: 0.3, cache_write: 3.75 } },
    { name: "claude-haiku-4-5", provider: "anthropic", tier: "fast", price: { in: 1, out: 5 } },
    { name: "local-coder", provider: "openai", tier: "code" },
  ],
  aliases: {},
  defaults: {},
  memory: { enabled: false, quiet_minutes: 15, judge_model: "claude-haiku-4-5", reflection_model: "claude-haiku-4-5", max_memories_per_pass: 5, inject_limit: 5, inject_budget_bytes: 32768, withheld_tools: [] },
  trajectory: { store_bodies: "full", mask_secrets: true },
  clients: {}, require_token: false, timezone: "UTC", listen_extra: [], dashboard: { thresholds: {}, daily_spend_cap_usd: 1, storage_warn_gb: 10 }, discovery: { refresh_hours: 6 }, routing: { fallback: true }, tools: { reach: { enabled: false, command: "agent-reach", timeout_s: 60, max_chars: 20000, concurrency: 4 }, cookbook: { enabled: false, db: "", max_chars: 20000 } }, measure: { tool_result_warn_chars: 30000, search_tools: ["search_web"], baselines_dir: "docs/notes/baselines", review_model: null, review_max_chars: 12000 },
  ...over,
});

/** A file with the M5 schema and a replay of the claude-code fixture, not yet opened by openDb. */
function m5(): string {
  const path = file();
  const raw = new DatabaseSync(path);
  raw.exec(readFileSync("test/fixtures/m5-db.sql", "utf8"));
  raw.close();
  return path;
}

test("fresh db: schema_version has 1; every §9.1 table and index exists; journal_mode is wal on a file db", () => {
  const db = openDb(file());
  expect(SCHEMA_VERSION).toBe(8); // stage 3a review: version 2 adds request_meta.context_status and the dashboard's covering indexes; stage 3b: 3 widens the annotation label; M10.6: 4; M11: 5 route_decisions; routing ladder: 6 ladder columns and route_outcomes; memory Stage 1: 7 turns.turn_key, user_index; Jev router: 8 route_judgments and four route_decisions columns
  expect(db.prepare("select version from schema_version").all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }]);
  const names = (type: string) => (db.prepare("select name from sqlite_master where type = ?").all(type) as Obj[]).map((r) => r.name);
  expect(names("table")).toEqual(expect.arrayContaining(TABLES));
  expect(names("index")).toEqual(expect.arrayContaining(INDEXES));
  expect(db.prepare("pragma journal_mode").get()).toEqual({ journal_mode: "wal" });
  expect(db.prepare("select id, kind, command, version, config_hash, price_json from engine_runs").all()).toEqual([
    { id: LEGACY_RUN, kind: "cli", command: "legacy", version: "pre-M6", config_hash: "", price_json: "{}" },
  ]);
});

test("openDb twice on one file: the migration runs once (schema_version one row, no duplicate legacy run)", () => {
  const path = file();
  openDb(path).close();
  const db = openDb(path);
  expect(db.prepare("select count(*) as n from schema_version").get()).toEqual({ n: 8 }); // one row per version
  expect(db.prepare("select count(*) as n from engine_runs").get()).toEqual({ n: 1 });
});

test("an M5 database (test/fixtures/m5-db.sql) upgrades: every request has request_meta (legacy run, ok from error_json), every conversation has conversation_meta 'unknown'; rows and bodies unchanged", () => {
  const path = m5();
  const raw = new DatabaseSync(path);
  const before = raw.prepare("select * from requests order by id").all() as Obj[];
  const conversations = raw.prepare("select * from conversations order by id").all();
  raw.close();
  expect(before).toHaveLength(9);
  expect(before.filter((r) => r.error_json !== null).length).toBeGreaterThan(0);

  const db = openDb(path);
  expect(db.prepare("select * from requests order by id").all()).toEqual(before);
  expect(db.prepare("select * from conversations order by id").all()).toEqual(conversations);
  const meta = db.prepare("select * from request_meta order by request_id").all() as Obj[];
  expect(meta.map((m) => [m.request_id, m.run_id, m.ok, m.provider_kind])).toEqual(before.map((r) => [r.id, LEGACY_RUN, r.error_json === null ? 1 : 0, "unknown"]));
  expect(meta.every((m) => m.commons_ms === null && m.redactions === null && m.translated === 0)).toBe(true);
  expect(db.prepare("select conversation_id, project_source, profile from conversation_meta").all()).toEqual(
    (conversations as Obj[]).map((c) => ({ conversation_id: c.id, project_source: "unknown", profile: null })),
  );
  expect(db.prepare("select count(*) as n from context_items").get()).toEqual({ n: 0 });
});

test("startRun writes engine_runs with version, config_hash without keys or tokens (changing a key leaves the hash equal), price_json of the catalog", () => {
  const db = openDb(":memory:");
  const c = config();
  const run = startRun(db, c, "serve", null, "2026-10-22T08:00:00.000Z");
  expect(run).toMatchObject({ kind: "serve", command: null, version: JSON.parse(readFileSync("package.json", "utf8")).version, configHash: configHash(c) });
  expect(run.id).toMatch(/^run_[0-9a-f]{16}$/);
  const row = db.prepare("select * from engine_runs where id = ?").get(run.id) as Obj;
  expect(row).toMatchObject({ kind: "serve", command: null, started_at: "2026-10-22T08:00:00.000Z", version: run.version, config_hash: run.configHash });
  expect(JSON.parse(row.price_json)).toEqual({ "claude-sonnet-4-5": c.models[0]!.price, "claude-haiku-4-5": c.models[1]!.price });
  expect(priceSnapshot(c)).toEqual(JSON.parse(row.price_json));
  expect(row.config_hash).toMatch(/^[0-9a-f]{64}$/);

  const rekeyed = config({ providers: { anthropic: { kind: "anthropic", key: "sk-ant-two" }, openai: { kind: "openai", key: "sk-oa-two", url: "http://x/v1" } } });
  const withToken = (token: string) => ({ ...config(), clients: { chat: { token, mode: "chat", side_models: [] } } }) as Config;
  expect(configHash(rekeyed)).toBe(configHash(c));
  expect(configHash(withToken("tok-a"))).toBe(configHash(withToken("tok-b")));
  expect(configHash(withToken("tok-a"))).not.toBe(configHash(c));
  expect(configHash(config({ port: 4001 }))).not.toBe(configHash(c));
  expect(JSON.stringify(row)).not.toContain("sk-ant-one");
  const cli = startRun(db, c, "cli", "memory list");
  expect(db.prepare("select kind, command from engine_runs where id = ?").get(cli.id)).toEqual({ kind: "cli", command: "memory list" });
});

test("backfill fills the legacy price snapshot and provider_kind of legacy rows from the catalog; a second call changes nothing", () => {
  const db = openDb(m5());
  const c = config();
  backfill(db, c);
  expect(JSON.parse((db.prepare("select price_json from engine_runs where id = ?").get(LEGACY_RUN) as Obj).price_json)).toEqual(priceSnapshot(c));
  const kinds = db.prepare("select r.served_model, m.provider_kind from request_meta m join requests r on r.id = m.request_id").all() as Obj[];
  expect(kinds).toHaveLength(9);
  expect(kinds.every((k) => k.provider_kind === "anthropic")).toBe(true);

  const snapshot = () => [db.prepare("select * from engine_runs order by id").all(), db.prepare("select * from request_meta order by request_id").all()];
  const once = snapshot();
  backfill(db, config({ models: [{ name: "claude-sonnet-4-5", provider: "anthropic", tier: "code", price: { in: 99 } }] }));
  expect(snapshot()).toEqual(once);
});

test("a request written by RecordStore during an open migration transaction on another connection waits (busy_timeout) and then succeeds", async () => {
  const path = file();
  const db = openDb(path);
  const store = new RecordStore(db, { trajectoriesDir: join(path, "..", "trajectories"), storeBodies: "full", maskSecrets: true, ownSecrets: [] });
  // the other connection holds the write lock for 300 ms, as a migration in another process would
  const worker = new Worker(
    `const { DatabaseSync } = require("node:sqlite");
     const { parentPort, workerData } = require("node:worker_threads");
     const db = new DatabaseSync(workerData);
     db.exec("begin immediate");
     db.exec("create table if not exists migration_probe(x)");
     parentPort.postMessage("locked");
     Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
     db.exec("commit");
     db.close();`,
    { eval: true, workerData: path },
  );
  await once(worker, "message");
  const t0 = Date.now();
  const out = store.write({
    identity: { conversationId: "cv_busy", conversationKey: "k", client: "claude_code" }, at: "2026-10-22T08:00:00.000Z", endpoint: "messages", origin: "client",
    requestedModel: "m", servedModel: "m", servedProvider: "p", stream: false, requestBody: {}, responseBody: {}, delta: {},
    usage: { input: null, output: null, cache_read: null, cache_write: null }, costUsd: null, firstByteMs: null, durationMs: 1, stopReason: null, error: null,
  });
  expect(Date.now() - t0).toBeGreaterThanOrEqual(200);
  expect(db.prepare("select count(*) as n from requests where id = ?").get(out.requestId)).toEqual({ n: 1 });
  await once(worker, "exit");
});

test("backfill reads requests by primary key, never a scan (EXPLAIN QUERY PLAN), and skips the update when no legacy row is unknown", () => {
  const db = openDb(m5());
  const plan = (db.prepare(`explain query plan ${BACKFILL_KIND_SQL}`).all("anthropic", LEGACY_RUN, "m") as Obj[]).map((r) => r.detail as string);
  expect(plan.some((d) => /SEARCH r USING INDEX sqlite_autoindex_requests_1/.test(d))).toBe(true);
  expect(plan.some((d) => /SCAN (r|requests)\b/.test(d))).toBe(false);
  backfill(db, config());
  db.exec("create trigger no_update before update on request_meta begin select raise(abort, 'updated'); end");
  expect(() => backfill(db, config())).not.toThrow(); // nothing left unknown: no update is attempted
});

test("schema version 2: a version-1 database gains request_meta.context_status (backfilled from delta_json) and the dashboard's covering indexes, once; the M5 fixture reaches version 2", () => {
  const path = file();
  const v1 = openDb(path);
  // back to version 1: no column, no version-2 indexes, a row whose delta carries a context status and one without
  v1.exec(`drop index requests_window; drop index requests_conversation; drop index turns_start; drop index request_meta_reflection;
    alter table request_meta drop column context_status; delete from schema_version where version >= 2; alter table route_decisions drop column family; alter table route_decisions drop column score; alter table route_decisions drop column rung; alter table route_decisions drop column pool; alter table route_decisions drop column pick; alter table route_decisions drop column classifier_model; alter table route_decisions drop column classifier_prompt; alter table route_decisions drop column judgment_id; alter table route_decisions drop column provisional; alter table route_decisions drop column weighting; alter table route_decisions drop column borrowed; alter table reflection_runs drop column outcome_missing; alter table request_meta drop column tools_offered; alter table request_meta drop column tools_bytes; alter table request_meta drop column system_bytes; alter table request_meta drop column tools_names; alter table tool_calls drop column result_chars; alter table tool_calls drop column result_error; alter table turns drop column turn_key; alter table turns drop column user_index;
    insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv1', 'k', 'other', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
    insert into requests(id, conversation_id, seq, at, endpoint, requested_model, served_model, served_provider, stream, delta_json, duration_ms) values
      ('rq1', 'cv1', 1, '2026-10-01T00:00:00Z', 'messages', 'm', 'm', 'p', 1, '{"kind":"user_text","text":"t","context":{"status":"timeout","items":[]}}', 1),
      ('rq2', 'cv1', 2, '2026-10-01T00:00:01Z', 'messages', 'm', 'm', 'p', 1, '{"kind":"continue"}', 1);
    insert into request_meta(request_id, run_id, ok, provider_kind) values ('rq1', 'run_legacy', 1, 'unknown'), ('rq2', 'run_legacy', 1, 'unknown');`);
  v1.close();
  const db = openDb(path);
  expect(db.prepare("select version from schema_version order by version").all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }]);
  expect(db.prepare("select request_id, context_status from request_meta order by request_id").all()).toEqual([{ request_id: "rq1", context_status: "timeout" }, { request_id: "rq2", context_status: null }]);
  const indexes = (db.prepare("select name from sqlite_master where type = 'index'").all() as Obj[]).map((r) => r.name);
  expect(indexes).toEqual(expect.arrayContaining(["requests_window", "requests_conversation", "turns_start", "request_meta_reflection"]));
  db.close();
  const again = openDb(path); // a rerun is a no-op
  expect(again.prepare("select count(*) as n from schema_version").get()).toEqual({ n: 8 });
  const m5db = openDb(m5());
  expect(m5db.prepare("select max(version) as v from schema_version").get()).toEqual({ v: 8 });
  expect((m5db.prepare("select count(*) as n from request_meta where context_status is null").get() as Obj).n).toBe((m5db.prepare("select count(*) as n from request_meta").get() as Obj).n);
});

test("schema version 3: a version-2 database rebuilds annotations with the widened label check, rows and indexes kept; rerun is a no-op", () => {
  const path = file();
  const v2 = openDb(path);
  // back to version 2: the version-1 annotations table (no memory_baseline in the label check) holding two rows
  v2.exec(`drop table annotations; delete from schema_version where version >= 3; alter table route_decisions drop column family; alter table route_decisions drop column score; alter table route_decisions drop column rung; alter table route_decisions drop column pool; alter table route_decisions drop column pick; alter table route_decisions drop column classifier_model; alter table route_decisions drop column classifier_prompt; alter table route_decisions drop column judgment_id; alter table route_decisions drop column provisional; alter table route_decisions drop column weighting; alter table route_decisions drop column borrowed; alter table reflection_runs drop column outcome_missing; alter table request_meta drop column tools_offered; alter table request_meta drop column tools_bytes; alter table request_meta drop column system_bytes; alter table request_meta drop column tools_names; alter table tool_calls drop column result_chars; alter table tool_calls drop column result_error; alter table turns drop column turn_key; alter table turns drop column user_index;
    create table annotations(id text primary key, target_kind text not null
        check (target_kind in ('request','turn','conversation','memory','reflection_run')),
      target_id text not null,
      label text not null check (label in ('bad_answer','wrong_memory_injected','missed_memory','memory_wrong',
        'memory_should_not_exist','slow','too_expensive','wrong_model','good_example','other')),
      ref_id text, note text, compare_group text,
      status text not null default 'open' check (status in ('open','resolved','wont_fix')),
      resolution text, created_at text not null, resolved_at text);
    create index annotations_target on annotations(target_kind, target_id);
    insert into annotations(id, target_kind, target_id, label, ref_id, note, compare_group, status, resolution, created_at, resolved_at) values
      ('an1', 'request', 'rq1', 'missed_memory', 'mem1', 'should have come', null, 'open', null, '2026-10-01T00:00:00Z', null),
      ('an2', 'memory', 'mem2', 'memory_wrong', null, null, 'cmp_1', 'resolved', 'fixed', '2026-10-02T00:00:00Z', '2026-10-03T00:00:00Z');`);
  const before = v2.prepare("select * from annotations order by id").all();
  expect(() => v2.prepare("insert into annotations(id, target_kind, target_id, label, created_at) values ('x', 'request', 'r', 'memory_baseline', 't')").run()).toThrow(/CHECK/);
  v2.close();
  const db = openDb(path);
  expect(db.prepare("select version from schema_version order by version").all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }]);
  expect(db.prepare("select * from annotations order by id").all()).toEqual(before);
  expect(db.prepare("select name from sqlite_master where type = 'index' and tbl_name = 'annotations' and name = 'annotations_target'").all()).toHaveLength(1);
  db.prepare("insert into annotations(id, target_kind, target_id, label, created_at) values ('an3', 'request', 'rq1', 'memory_baseline', '2026-10-04T00:00:00Z')").run();
  expect(() => db.prepare("insert into annotations(id, target_kind, target_id, label, created_at) values ('an4', 'request', 'rq1', 'nonsense', 't')").run()).toThrow(/CHECK/);
  const sql = (db.prepare("select sql from sqlite_master where name = 'annotations'").get() as Obj).sql;
  db.close();
  const again = openDb(path); // a rerun is a no-op: same table, same rows
  expect(again.prepare("select count(*) as n from schema_version").get()).toEqual({ n: 8 });
  expect((again.prepare("select sql from sqlite_master where name = 'annotations'").get() as Obj).sql).toBe(sql);
  expect(again.prepare("select count(*) as n from annotations").get()).toEqual({ n: 3 });
});

test("addRunPrice adds a missing model; a second call with another price leaves the first value; another run's snapshot is untouched (Review Focus 5)", () => {
  const db = openDb(":memory:");
  const c = config();
  const a = startRun(db, c, "serve", null);
  const b = startRun(db, c, "serve", null);
  const prices = (id: string) => JSON.parse((db.prepare("select price_json from engine_runs where id = ?").get(id) as Obj).price_json);
  addRunPrice(db, a.id, "x/model:free", { in: 1, out: 1 });
  addRunPrice(db, a.id, "x/model:free", { in: 2, out: 2 }); // a refresh brought a new price: run A keeps 1
  addRunPrice(db, a.id, "claude-haiku-4-5", { in: 9, out: 9 }); // a yaml price already in the snapshot is never changed
  addRunPrice(db, a.id, 'we"ird\name', { in: 0.5 });
  expect(prices(a.id)).toEqual({ ...priceSnapshot(c), "x/model:free": { in: 1, out: 1 }, 'we"ird\name': { in: 0.5 } });
  expect(prices(b.id)).toEqual(priceSnapshot(c));
  addRunPrice(db, b.id, "x/model:free", { in: 2, out: 2 });
  expect(prices(b.id)["x/model:free"]).toEqual({ in: 2, out: 2 });
  expect(prices(a.id)["x/model:free"]).toEqual({ in: 1, out: 1 });
  addRunPrice(db, "run_missing", "x/model:free", { in: 3 }); // no such run: nothing to do, no throw
  expect(db.prepare("select count(*) n from engine_runs where id = 'run_missing'").get()).toEqual({ n: 0 });
});

test("version 6 adds ladder columns and route_outcomes", () => {
  const path = file();
  const v5 = new DatabaseSync(path);
  migrateTo(v5, 5);
  v5.exec(`insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv1', 'k', 'other', '2026-11-18T00:00:00Z', '2026-11-18T00:00:00Z');
    insert into route_decisions(id, conversation_id, at, tier, model, decided_by, reason) values ('rd1', 'cv1', '2026-11-18T00:00:00Z', 'fast', 'm', 'model', 'r');`);
  v5.close();
  const db = openDb(path);
  expect(db.prepare("select family, score, rung, pool, pick, classifier_model, classifier_prompt from route_decisions where id = 'rd1'").get()).toEqual({ family: null, score: null, rung: null, pool: null, pick: null, classifier_model: null, classifier_prompt: null });
  expect(db.prepare("select outcome_missing from reflection_runs").all()).toEqual([]);
  const outcome = db.prepare("insert into route_outcomes(id, conversation_id, decision_id, at, source, model_graded, task) values (?, 'cv1', 'rd1', '2026-11-18T01:00:00Z', ?, 'm', ?)");
  outcome.run("ro1", "judge", "done");
  expect(() => outcome.run("ro2", "judge", "maybe")).toThrow(/CHECK/);
  expect(() => db.prepare("update route_decisions set pick = 'best' where id = 'rd1'").run()).toThrow(/CHECK/);
  db.close();
});
