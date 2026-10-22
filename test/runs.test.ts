import { test, expect } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { openDb, SCHEMA_VERSION } from "../src/db.ts";
import { backfill, BACKFILL_KIND_SQL, configHash, LEGACY_RUN, priceSnapshot, startRun } from "../src/runs.ts";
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
  memory: { enabled: false, quiet_minutes: 15, judge_model: "claude-haiku-4-5", reflection_model: "claude-haiku-4-5", max_memories_per_pass: 5, inject_limit: 5 },
  trajectory: { store_bodies: "full", mask_secrets: true },
  clients: {}, require_token: false, timezone: "UTC", listen_extra: [], dashboard: { thresholds: {}, daily_spend_cap_usd: 1, storage_warn_gb: 10 },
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
  expect(SCHEMA_VERSION).toBe(1);
  expect(db.prepare("select version from schema_version").all()).toEqual([{ version: 1 }]);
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
  expect(db.prepare("select count(*) as n from schema_version").get()).toEqual({ n: 1 });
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
