import { test, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrateTo, openDb } from "../src/db.ts";
import { RecordStore, type RequestRecord } from "../src/record.ts";
import { requestShape } from "../src/shape.ts";
import { LEGACY_RUN } from "../src/runs.ts";
import type { Identity } from "../src/identity.ts";

const identity: Identity = {
  conversationId: "cv_test0000000000000000",
  conversationKey: "k".repeat(64),
  sessionId: "sess-1",
  client: "claude_code",
  clientVersion: "2.0.1",
  project: "shop",
};

function record(over: Partial<RequestRecord> = {}): RequestRecord {
  return {
    identity,
    at: "2026-10-20T10:00:00.000Z",
    endpoint: "messages",
    origin: "client",
    requestedModel: "sonnet",
    servedModel: "claude-sonnet-4-5",
    servedProvider: "anthropic",
    stream: true,
    requestBody: { model: "sonnet", messages: [{ role: "user", content: "hi" }], tools: [{ name: "t" }] },
    responseBody: { content: [{ type: "text", text: "hello" }], stop_reason: "end_turn" },
    delta: { kind: "user_text", text: "hi" },
    usage: { input: 10, output: 5, cache_read: null, cache_write: null },
    costUsd: 0.001,
    firstByteMs: 120,
    durationMs: 900,
    stopReason: "end_turn",
    error: null,
    ...over,
  };
}

function setup(storeBodies: "full" | "delta" | "none" = "full") {
  const db = openDb(":memory:");
  const dir = join(mkdtempSync(join(tmpdir(), "commons-rec-")), "trajectories");
  const store = new RecordStore(db, { trajectoriesDir: dir, storeBodies, maskSecrets: true, ownSecrets: ["OWNSECRETVALUE123456"] });
  return { db, dir, store };
}

test("schema creates the M1 and M2 tables", () => {
  const db = openDb(":memory:");
  const names = db
    .prepare("select name from sqlite_master where type = 'table' and name not like 'memories_fts_%' order by name")
    .all()
    .map((r) => (r as { name: string }).name);
  // M6 Task 1 adds the §9.1 tables (annotations … schema_version) to the M1 and M2 ones
  expect(names).toEqual([
    "annotations", "context_blocks", "context_items", "conversation_meta", "conversations", "engine_runs", "eval_results", "eval_runs", "events",
    "memories", "memories_fts", "memory_audit", "memory_audit_meta", "memory_saves", "reflection_run_meta", "reflection_runs", "request_meta", "requests", "route_decisions", "route_judgments", "route_outcomes",
    "save_decisions", "schema_version", "tool_calls", "turns",
  ]);
  openDb(":memory:"); // idempotent: `if not exists`
});

test("write assigns seq per conversation and upserts the conversation row", () => {
  const { store } = setup();
  const a = store.write(record({ at: "2026-10-20T10:00:00.000Z" }));
  const b = store.write(record({ at: "2026-10-20T10:01:00.000Z", identity: { ...identity, project: "other" } }));
  expect(a).toEqual({ requestId: expect.stringMatching(/^rq_[0-9a-f]{16}$/), seq: 1, conversationId: identity.conversationId });
  expect(b.seq).toBe(2);
  expect(b.requestId).not.toBe(a.requestId);
  const c = store.conversation(identity.conversationId)!;
  expect(c).toMatchObject({
    session_id: "sess-1",
    conversation_key: identity.conversationKey,
    client: "claude_code",
    client_version: "2.0.1",
    project: "shop", // the first non-null value wins
    first_at: "2026-10-20T10:00:00.000Z",
    last_at: "2026-10-20T10:01:00.000Z",
    request_count: 2,
    turn_count: 0,
  });
  const rows = store.requests(identity.conversationId);
  expect(rows.map((r) => r.seq)).toEqual([1, 2]);
  expect(rows[0]).toMatchObject({ id: a.requestId, endpoint: "messages", origin: "client", purpose: null, stream: 1, served_provider: "anthropic", turn_id: null, error_json: null });
  // another conversation starts at seq 1
  const other = store.write(record({ identity: { ...identity, conversationId: "cv_other00000000000000000", sessionId: undefined, project: undefined } }));
  expect(other.seq).toBe(1);
  expect(store.conversation("cv_other00000000000000000")).toMatchObject({ session_id: null, project: null });
  expect(store.conversation("cv_missing")).toBeUndefined();
});

test("bodies are masked before storing and before the JSONL line", () => {
  const { store, dir } = setup();
  const text = "API_KEY=abcdefghijklmnopqrstuvwx and OWNSECRETVALUE123456";
  store.write(record({ requestBody: { messages: [{ role: "user", content: text }] }, delta: { kind: "user_text", text } }));
  const row = store.requests(identity.conversationId)[0]!;
  expect(row.request_json).toContain("abcdef…uvwx");
  expect(row.request_json).not.toContain("abcdefghijklmnopqrstuvwx");
  expect(row.request_json).not.toContain("OWNSECRETVALUE123456");
  expect(row.delta_json).toContain("abcdef…uvwx");
  const line = readFileSync(join(dir, `${identity.conversationId}.jsonl`), "utf8");
  expect(line).toContain("abcdef…uvwx");
  expect(line).not.toContain("abcdefghijklmnopqrstuvwx");
  expect(line).not.toContain("OWNSECRETVALUE123456");
});

test("store_bodies: delta keeps delta_json and nulls request_json/response_json; none keeps neither", () => {
  const d = setup("delta");
  d.store.write(record());
  const dr = d.store.requests(identity.conversationId)[0]!;
  expect(dr.request_json).toBeNull();
  expect(dr.response_json).toBeNull();
  expect(JSON.parse(dr.delta_json!)).toEqual({ kind: "user_text", text: "hi" });
  const n = setup("none");
  n.store.write(record());
  const nr = n.store.requests(identity.conversationId)[0]!;
  expect([nr.request_json, nr.response_json, nr.delta_json]).toEqual([null, null, null]);
  const f = setup("full");
  f.store.write(record());
  const fr = f.store.requests(identity.conversationId)[0]!;
  expect(JSON.parse(fr.request_json!).model).toBe("sonnet");
  expect(JSON.parse(fr.response_json!).stop_reason).toBe("end_turn");
});

test("usage null stays NULL, not 0", () => {
  const { store, db } = setup();
  const { requestId } = store.write(
    record({ usage: { input: null, output: null, cache_read: null, cache_write: null }, costUsd: null, firstByteMs: null, stopReason: "aborted" }),
  );
  const r = db
    .prepare(
      "select usage_input is null as ui, usage_output is null as uo, cache_read is null as cr, cache_write is null as cw, cost_usd is null as c, first_byte_ms is null as f from requests where id = ?",
    )
    .get(requestId) as Record<string, number>;
  expect(r).toEqual({ ui: 1, uo: 1, cr: 1, cw: 1, c: 1, f: 1 });
  const row = store.requests(identity.conversationId)[0]!;
  expect(row.usage_input).toBeNull();
  expect(row.cache_read).toBeNull();
  expect(row.stop_reason).toBe("aborted");
});

test("JSONL line has the §12 shape", () => {
  const { store, dir } = setup();
  store.write(record());
  store.write(
    record({
      responseBody: null,
      stopReason: null,
      usage: { input: null, output: null, cache_read: null, cache_write: null },
      costUsd: null,
      firstByteMs: null,
      error: { code: "upstream.http_500", owner: "provider", retry: "backoff", status: 500, message: "boom" },
    }),
  );
  const lines = readFileSync(join(dir, `${identity.conversationId}.jsonl`), "utf8").trimEnd().split("\n");
  expect(lines).toHaveLength(2);
  const one = JSON.parse(lines[0]!);
  expect(one).toEqual({
    seq: 1,
    at: "2026-10-20T10:00:00.000Z",
    endpoint: "messages",
    client: { name: "claude_code", version: "2.0.1", sessionId: "sess-1" },
    model: { requested: "sonnet", served: "claude-sonnet-4-5", provider: "anthropic" },
    stream: true,
    request: { toolCount: 1, messageCount: 1, new: [{ kind: "user_text", text: "hi" }] },
    response: {
      status: 200,
      stopReason: "end_turn",
      content: [{ type: "text", text: "hello" }],
      usage: { input: 10, output: 5, cache_read: null, cache_write: null },
      costUsd: 0.001,
      firstByteMs: 120,
      durationMs: 900,
    },
  });
  expect("error" in one).toBe(false);
  const two = JSON.parse(lines[1]!);
  expect(two.seq).toBe(2);
  expect(two.response).toMatchObject({ status: 500, stopReason: null, content: [], costUsd: null });
  expect(two.error).toEqual({ code: "upstream.http_500", owner: "provider", retry: "backoff" });
});

test("a write failure throws a TypedError with code record.write_failed", () => {
  const { store, db, dir } = setup();
  db.close();
  let caught: unknown;
  try {
    store.write(record());
  } catch (e) {
    caught = e;
  }
  expect(caught).toMatchObject({ code: "record.write_failed", owner: "commons", retry: "unknown" });
  expect(existsSync(join(dir, `${identity.conversationId}.jsonl`))).toBe(false);
});

test("project: the first non-null value wins, a later one never changes it", () => {
  const { store } = setup();
  const id = (project: string | undefined) => ({ ...identity, project });
  store.write(record({ identity: id(undefined) })); // a title side call with no working directory in its system prompt
  expect(store.conversation(identity.conversationId)!.project).toBeNull();
  store.write(record({ identity: id("shop") }));
  expect(store.conversation(identity.conversationId)!.project).toBe("shop");
  store.write(record({ identity: id("other") }));
  expect(store.conversation(identity.conversationId)!.project).toBe("shop");
});

test("error_json is masked like the bodies", () => {
  const { store } = setup();
  store.write(record({ error: { code: "upstream.unreachable", owner: "provider", retry: "backoff", message: "connect OWNSECRETVALUE123456 failed" } }));
  const [row] = store.requests(identity.conversationId);
  expect(row!.error_json).not.toContain("OWNSECRETVALUE123456");
  expect(JSON.parse(row!.error_json!)).toMatchObject({ code: "upstream.unreachable", owner: "provider", retry: "backoff" });
});

test("schema has memories, memories_fts, memory_audit, context_blocks", () => {
  const db = openDb(":memory:");
  const names = db.prepare("select name from sqlite_master where type in ('table', 'trigger')").all().map((r) => (r as { name: string }).name);
  expect(names).toEqual(expect.arrayContaining(["memories", "memories_fts", "memory_audit", "context_blocks", "memories_ai", "memories_ad", "memories_au"]));
});

test("fts triggers: inserting a memory makes it findable; updating re-indexes it; deleting removes it", () => {
  const db = openDb(":memory:");
  const insert = db.prepare(
    "insert into memories(id, kind, project, title, content, valid_from, confidence, created_at, updated_at) values (?, 'procedure', 'shop', ?, ?, '2026-10-20', 55, 't', 't')",
  );
  insert.run("mem_1", "Deploy window", "Mon-Wed before 14:00 UTC");
  insert.run("mem_2", "Warehouse owner", "Dana");
  const find = (q: string) =>
    db.prepare("select m.id from memories_fts f join memories m on m.rowid = f.rowid where memories_fts match ?").all(q).map((r) => (r as { id: string }).id);
  expect(find("deploy")).toEqual(["mem_1"]);
  db.prepare("update memories set title = ?, content = ? where id = ?").run("Release window", "Thu only", "mem_1");
  expect(find("deploy")).toEqual([]);
  expect(find("release")).toEqual(["mem_1"]);
  db.prepare("delete from memories where id = ?").run("mem_1");
  expect(find("release")).toEqual([]);
  expect(find("dana")).toEqual(["mem_2"]);
  db.exec("insert into memories_fts(memories_fts) values('integrity-check')"); // throws when the index and the table disagree
});

test("schema has reflection_runs and memory_saves; failure check rejects 'other'", () => {
  const db = openDb(":memory:");
  db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_1', 'k', 'claude-code', 't', 't')").run();
  const run = db.prepare(
    `insert into reflection_runs(id, conversation_id, at, from_turn, to_turn, turns, memories_returned, saved, unchanged, failed, parse_ok, attempts, failure, model, usage_input, usage_output, ms)
     values (?, 'cv_1', 't', 0, 3, 3, 2, 1, 1, 0, 1, 1, ?, 'm', null, null, 10)`,
  );
  for (const [i, f] of [null, "parse", "save", "call"].entries()) run.run(`rr_${i}`, f);
  expect(() => run.run("rr_x", "other")).toThrow(/CHECK constraint/);
  expect(db.prepare("select usage_input from reflection_runs where id = 'rr_0'").get()).toEqual({ usage_input: null });
  const save = db.prepare("insert into memory_saves(source_conversation_id, idempotency_key, memory_id, outcome, at) values ('cv_1', 'k1', ?, 'created', 't')");
  save.run("mem_1");
  expect(() => save.run("mem_2")).toThrow(/UNIQUE|PRIMARY KEY/);
  const idx = db.prepare("select name from sqlite_master where type = 'index' and name = 'reflection_runs_conv'").all();
  expect(idx).toHaveLength(1);
});

test("switchedFrom and compareGroup are written to switched_from and compare_group; absent → NULL", () => {
  const { db, store } = setup();
  const a = store.write(record({ switchedFrom: "claude-opus-4", compareGroup: "cg_1" }));
  const b = store.write(record());
  const get = (id: string) => db.prepare("select switched_from, compare_group from requests where id = ?").get(id);
  expect(get(a.requestId)).toEqual({ switched_from: "claude-opus-4", compare_group: "cg_1" });
  expect(get(b.requestId)).toEqual({ switched_from: null, compare_group: null });
});

test("write inserts request_meta in the same transaction: ok, run_id, provider_kind, redactions count; a failing meta insert rolls back the request row", () => {
  const { db, dir, store } = setup();
  const secret = "OWNSECRETVALUE123456";
  const a = store.write(record({
    requestBody: { model: "sonnet", messages: [{ role: "user", content: `${secret} and API_TOKEN=abcdef1234567890uvwxyz` }] },
    delta: { kind: "user_text", text: secret },
    meta: { providerKind: "anthropic", routeSource: "alias", identitySource: "session_header", commonsMs: 4, identityMs: 1, routeMs: 1, contextMs: null },
  }));
  const meta = (id: string) => db.prepare("select * from request_meta where request_id = ?").get(id) as Record<string, unknown>;
  // two masked in the request body, one in the delta; the response has none
  expect(meta(a.requestId)).toMatchObject({ run_id: LEGACY_RUN, ok: 1, provider_kind: "anthropic", translated: 0, route_source: "alias", identity_source: "session_header", commons_ms: 4, identity_ms: 1, route_ms: 1, context_ms: null, redactions: 3, dropped_fields: null, lost_race: 0, ui_memory: 0, reflection_run_id: null });
  const e = store.write(record({ error: { code: "upstream.http_500", owner: "provider", retry: "backoff", status: 500 } }));
  expect(meta(e.requestId)).toMatchObject({ ok: 0, provider_kind: "unknown", redactions: 0 });

  const run = new RecordStore(db, { trajectoriesDir: dir, storeBodies: "delta", maskSecrets: true, ownSecrets: [secret], runId: "run_0123456789abcdef" });
  const d = run.write(record({ requestBody: { secret }, delta: { kind: "user_text", text: secret }, meta: { providerKind: "openai", translated: true, droppedFields: ["metadata", "cache_control"], parseFault: "commons.parse_failed" } }));
  // the request body is not stored under "delta", so only the delta's value counts
  expect(meta(d.requestId)).toMatchObject({ run_id: "run_0123456789abcdef", provider_kind: "openai", translated: 1, dropped_fields: '["metadata","cache_control"]', parse_fault: "commons.parse_failed", redactions: 1 });

  db.exec("create trigger meta_down before insert on request_meta begin select raise(abort, 'meta down'); end");
  const before = db.prepare("select count(*) as n from requests").get();
  const lines = readFileSync(join(dir, `${identity.conversationId}.jsonl`), "utf8");
  expect(() => store.write(record())).toThrow(/meta down/);
  expect(db.prepare("select count(*) as n from requests").get()).toEqual(before);
  expect(readFileSync(join(dir, `${identity.conversationId}.jsonl`), "utf8")).toBe(lines);
});

test("write inserts conversation_meta once per conversation with project_source and profile", () => {
  const { db, store } = setup();
  store.write(record({ identity: { ...identity, projectSource: "header" }, meta: { providerKind: "anthropic", profile: "chat" } }));
  store.write(record({ identity: { ...identity, projectSource: "cwd" }, meta: { providerKind: "anthropic", profile: "other" } }));
  store.write(record({ identity: { ...identity, conversationId: "cv_none0000000000000000" } }));
  expect(db.prepare("select conversation_id, project_source, profile, first_text_hash from conversation_meta order by conversation_id").all()).toEqual([
    { conversation_id: "cv_none0000000000000000", project_source: "none", profile: null, first_text_hash: null },
    { conversation_id: identity.conversationId, project_source: "header", profile: "chat", first_text_hash: null },
  ]);
});

const columns = (db: DatabaseSync, table: string) => (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

test("schema 4: fresh database has the new columns (schema_version now 8); reopening applies nothing", () => {
  const path = join(mkdtempSync(join(tmpdir(), "commons-v4-")), "commons.db");
  const db = openDb(path);
  expect(columns(db, "request_meta")).toEqual(expect.arrayContaining(["tools_offered", "tools_bytes", "system_bytes", "tools_names"]));
  expect(columns(db, "tool_calls")).toEqual(expect.arrayContaining(["result_chars", "result_error"]));
  expect(db.prepare("select max(version) as v from schema_version").get()).toEqual({ v: 8 });
  db.close();
  const again = openDb(path);
  expect(again.prepare("select count(*) as n from schema_version").get()).toEqual({ n: 8 });
  again.close();
});

test("schema 5: a database at schema 4 gains route_decisions, rows kept; a fresh one has it", () => {
  const path = join(mkdtempSync(join(tmpdir(), "commons-v5-")), "commons.db");
  const v4 = new DatabaseSync(path);
  migrateTo(v4, 4);
  v4.exec("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv1', 'k', 'other', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')");
  v4.close();
  const db = openDb(path);
  expect(db.prepare("select max(version) as v from schema_version").get()).toEqual({ v: 8 });
  expect(columns(db, "route_decisions")).toEqual(["id", "conversation_id", "at", "tier", "model", "decided_by", "reason", "confidence", "classifier_request_id", "family", "score", "rung", "pool", "pick", "classifier_model", "classifier_prompt", "judgment_id", "provisional", "weighting", "borrowed"]); // + routing ladder schema 6, + Jev router schema 8
  expect(db.prepare("select count(*) as n from conversations").get()).toEqual({ n: 1 });
  db.close();
});

test("schema 8: route_judgments exists with spec §8 columns; route_decisions has judgment_id, provisional, weighting, borrowed; a schema-6 db migrates with its rows intact", () => {
  const path = join(mkdtempSync(join(tmpdir(), "commons-v7-")), "commons.db");
  const v6 = new DatabaseSync(path);
  migrateTo(v6, 6);
  v6.exec(`insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv1', 'k', 'other', '2026-11-26T00:00:00Z', '2026-11-26T00:00:00Z');
    insert into route_decisions(id, conversation_id, at, tier, model, decided_by, reason, family, score, rung, pool, pick) values ('rd1', 'cv1', '2026-11-26T00:00:00Z', 'fast', 'm', 'model', 'r', 'chat', 1, 1, '["m"]', 'only');`);
  v6.close();
  const db = openDb(path);
  expect(columns(db, "route_judgments")).toEqual(["id", "conversation_id", "at", "kind", "model", "prompt", "ok", "error", "ms", "input_tokens", "cost_usd",
    "family", "family_p", "p", "score", "confidence", "opener", "cheap_fails", "new_task", "rung", "bound_rung", "acted"]);
  expect(db.prepare("select id, rung, judgment_id, provisional, weighting, borrowed from route_decisions").all()).toEqual([{ id: "rd1", rung: 1, judgment_id: null, provisional: null, weighting: null, borrowed: null }]);
  expect(() => db.prepare("update route_decisions set weighting = 'cheapest' where id = 'rd1'").run()).toThrow(/CHECK/);
  const judgment = db.prepare("insert into route_judgments(id, conversation_id, at, kind, prompt, ok, ms, acted) values (?, 'cv1', '2026-11-26T00:00:01Z', 'first', 'p', 1, 5, ?)");
  judgment.run("rj1", "bind");
  expect(() => judgment.run("rj2", "maybe")).toThrow(/CHECK/);
  expect((db.prepare("pragma index_list(route_judgments)").all() as { name: string }[]).map((i) => i.name).sort()).toEqual(["route_judgments_at", "route_judgments_conv", "sqlite_autoindex_route_judgments_1"]);
  db.close();
});

test("a v3 file gains the columns and keeps every annotation", () => {
  const path = join(mkdtempSync(join(tmpdir(), "commons-v3-")), "commons.db");
  const v3 = new DatabaseSync(path);
  migrateTo(v3, 3);
  const labels = ["bad_answer", "wrong_memory_injected", "missed_memory", "memory_wrong", "memory_should_not_exist", "slow", "too_expensive", "wrong_model", "good_example", "memory_baseline", "other"];
  const insert = v3.prepare("insert into annotations(id, target_kind, target_id, label, ref_id, note, compare_group, status, resolution, created_at, resolved_at) values (?, 'request', ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  labels.forEach((l, i) => insert.run(`an${i}`, `rq${i}`, l, i % 2 ? `ref${i}` : null, `note ${i}`, i % 3 ? null : "cmp_1", ["open", "resolved", "wont_fix"][i % 3]!, i % 3 === 1 ? "fixed" : null, `2026-10-0${(i % 9) + 1}T00:00:00Z`, null));
  const before = v3.prepare("select * from annotations order by id").all();
  expect(columns(v3, "request_meta")).not.toContain("tools_offered");
  v3.close();
  const db = openDb(path);
  expect(db.prepare("select * from annotations order by id").all()).toEqual(before);
  expect(columns(db, "request_meta")).toEqual(expect.arrayContaining(["tools_offered", "tools_bytes", "system_bytes", "tools_names"]));
  expect(columns(db, "tool_calls")).toEqual(expect.arrayContaining(["result_chars", "result_error"]));
  expect(db.prepare("select name from sqlite_master where type = 'index' and name = 'annotations_target'").all()).toHaveLength(1);
  db.close();
});

test("an annotation with label benchmark can be inserted after migration 4", () => {
  const db = openDb(":memory:");
  db.prepare("insert into annotations(id, target_kind, target_id, label, created_at) values ('an1', 'request', 'rq1', 'benchmark', '2026-11-17T00:00:00Z')").run();
  expect(db.prepare("select label from annotations").get()).toEqual({ label: "benchmark" });
  expect(() => db.prepare("insert into annotations(id, target_kind, target_id, label, created_at) values ('an2', 'request', 'rq1', 'nonsense', 't')").run()).toThrow(/CHECK/);
});

const shapeCols = (db: DatabaseSync, id: string) =>
  db.prepare("select tools_offered, tools_bytes, system_bytes, tools_names from request_meta where request_id = ?").get(id) as Record<string, unknown>;

test("a side call records tools_offered 0", () => {
  const { db, store } = setup();
  const body = { model: "m", messages: [{ role: "user", content: "### Task: generate a title" }] }; // Open WebUI title call: no tools
  const { requestId } = store.write(record({ requestBody: body, delta: { kind: "side_call" }, purpose: "side", meta: { providerKind: "openai", shape: requestShape(body) } }));
  expect(shapeCols(db, requestId)).toEqual({ tools_offered: 0, tools_bytes: 0, system_bytes: 0, tools_names: "" });
});

test("tools_names written on the first request, NULL when unchanged, written again when a tool is added", () => {
  const { db, store } = setup();
  const write = (tools: { name: string }[]) => {
    const body = { model: "m", tools, messages: [] };
    return store.write(record({ requestBody: body, meta: { providerKind: "anthropic", shape: requestShape(body) } })).requestId;
  };
  const a = write([{ name: "b" }, { name: "a" }]);
  const b = write([{ name: "a" }, { name: "b" }]);
  const c = write([{ name: "a" }, { name: "b" }, { name: "c" }]);
  expect([a, b, c].map((id) => shapeCols(db, id).tools_names)).toEqual(["a,b", null, "a,b,c"]);
  expect(shapeCols(db, b).tools_offered).toBe(2);
});

test("a shape error leaves the columns NULL and the row is recorded", () => {
  const { db, store } = setup();
  const shape = { toolsOffered: 1, toolsBytes: 2, systemBytes: 3, get toolNames(): string[] { throw new Error("bad shape"); } };
  const { requestId } = store.write(record({ meta: { providerKind: "anthropic", shape } }));
  expect(shapeCols(db, requestId)).toEqual({ tools_offered: null, tools_bytes: null, system_bytes: null, tools_names: null });
  expect(db.prepare("select count(*) as n from requests where id = ?").get(requestId)).toEqual({ n: 1 });
});

test("migration 7 adds turn_key and user_index", () => {
  const path = join(mkdtempSync(join(tmpdir(), "commons-v7-")), "commons.db");
  const v6 = new DatabaseSync(path);
  migrateTo(v6, 6);
  v6.exec("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv1', 'k', 'other', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')");
  v6.exec("insert into turns(id, conversation_id, idx, started_seq, prompt_text, status) values ('tn1', 'cv1', 1, 1, 'hi', 'open')");
  v6.close();
  const db = openDb(path);
  expect(db.prepare("select max(version) as v from schema_version").get()).toEqual({ v: 8 });
  expect(columns(db, "turns")).toEqual(expect.arrayContaining(["turn_key", "user_index"]));
  expect(db.prepare("select id, turn_key, user_index from turns").all()).toEqual([{ id: "tn1", turn_key: null, user_index: null }]);
  db.close();
});

test("a failed JSONL append after the commit keeps the row and reports on stderr", () => {
  const { store, db, dir } = setup();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "blocker"), "x");
  const blocked = new RecordStore(db, { trajectoriesDir: join(dir, "blocker"), storeBodies: "full", maskSecrets: true, ownSecrets: [] }); // a file where the folder should be
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const { requestId } = blocked.write(record());
  expect(db.prepare("select 1 from requests where id = ?").get(requestId)).toBeTruthy();
  expect(String(err.mock.calls[0]?.[0])).toContain("record.jsonl_failed");
  err.mockRestore();
});
