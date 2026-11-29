import { test, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.ts";
import { DEFAULT_THRESHOLDS, METRICS, metric, type Range } from "../src/dashboard/metrics.ts";
import * as q from "../src/dashboard/queries.ts";
import { windowOf } from "../src/dashboard/queries.ts";
import { MemoryStore, type MemoryInput } from "../src/memory/store.ts";

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const R: Range = { from: "2026-10-01", to: "2026-10-07", tz: "UTC" }; // 7 days
const SONNET = { in: 3, out: 15, cache_read: 0.3, cache_write: 3.75 };
const PRICES_A = { sonnet: SONNET, haiku: { in: 1, out: 5, cache_read: 0.1, cache_write: 1.25 }, gpt: { in: 1, out: 10, cache_read: 0.1 } };
const PRICES_B = { ...PRICES_A, sonnet: { ...SONNET, in: 6 } }; // the price of sonnet input doubled between the two runs

type Req = {
  id: string; conv: string; seq: number; at: string; model: string; run: "run_a" | "run_b"; origin?: "client" | "commons"; purpose?: string | null; endpoint?: string;
  usage?: [number | null, number | null, number | null, number | null]; cost?: number | null; ok?: 0 | 1; kind?: string; stream?: 0 | 1; fb?: number | null;
  profile?: string | null; commons?: number | null; identity?: number | null; route?: number | null; context?: number | null; routeSource?: string | null;
  switched?: string | null; translated?: 0 | 1; fault?: string | null; status?: string | null;
};

/**
 * The metrics database: three client conversations (agent cv_a, librechat cv_lc, openwebui cv_ow) and cv_commons, rows from two engine runs
 * with different sonnet prices, NULL usage, an unpriced model, error rows, a side call, own calls (reflection, judge, request-path embeddings),
 * turns, context items, tool calls, events, decisions, reflection runs, audit rows from real store calls, split and colliding chats, flags,
 * eval results. Every expected value below is computed by hand from these rows.
 */
function build(): DatabaseSync {
  const db = openDb(":memory:");
  const run = db.prepare("insert into engine_runs(id, kind, command, started_at, version, git_sha, config_hash, price_json) values (?, 'serve', null, ?, ?, null, '', ?)");
  run.run("run_a", "2026-09-01T00:00:00Z", "1.0", JSON.stringify(PRICES_A));
  run.run("run_b", "2026-10-01T09:00:00Z", "2.0", JSON.stringify(PRICES_B));
  const conv = db.prepare("insert into conversations(id, conversation_key, client, project, first_at, last_at) values (?, ?, 'other', ?, ?, ?)");
  const cmeta = db.prepare("insert into conversation_meta(conversation_id, profile, first_text_hash, project_source) values (?, ?, ?, ?)");
  const chat = (id: string, profile: string | null, project: string | null, first: string, last: string, firstText?: string) => {
    conv.run(id, id, project, first, last);
    if (id !== "cv_commons") cmeta.run(id, profile, firstText ? sha(firstText) : null, profile ? "profile" : "cwd");
  };
  chat("cv_a", null, "alpha", "2026-10-01T10:00:00Z", "2026-10-01T10:10:00Z");
  chat("cv_lc", "librechat", "personal", "2026-10-01T10:00:00Z", "2026-10-01T12:00:00Z", "hello there");
  chat("cv_ow", "openwebui", "personal", "2026-10-01T10:00:00Z", "2026-10-01T10:30:00Z", "hello there"); // same words, other profile: no collision
  chat("cv_commons", null, null, "2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z");
  chat("cv_prev", null, "alpha", "2026-09-28T10:00:00Z", "2026-09-28T10:00:00Z"); // the week before the range
  // §6.2: cv_lc2 opens with cv_lc's second turn (trimmed history), cv_lc3 with cv_lc's first text but mid-history (date-variable), both within 24 h
  chat("cv_lc2", "librechat", "personal", "2026-10-01T13:00:00Z", "2026-10-01T14:00:00Z", "what about tomorrow");
  chat("cv_lc3", "librechat", "personal", "2026-10-02T08:00:00Z", "2026-10-02T08:30:00Z", "hello there");
  chat("cv_ow2", "openwebui", "personal", "2026-10-05T10:00:00Z", "2026-10-05T10:05:00Z", "hi");
  chat("cv_ow3", "openwebui", "personal", "2026-10-05T11:00:00Z", "2026-10-05T11:05:00Z", "hi"); // collides with cv_ow2; starts at its first message: no split

  const req = db.prepare(
    `insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream, delta_json,
      usage_input, usage_output, cache_read, cache_write, cost_usd, first_byte_ms, duration_ms, switched_from) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'p', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  );
  const meta = db.prepare(
    `insert into request_meta(request_id, run_id, ok, profile, route_source, provider_kind, translated, parse_fault, commons_ms, identity_ms, route_ms, context_ms, context_status)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const add = (r: Req) => {
    const [i, o, cr, cw] = r.usage ?? [null, null, null, null];
    const delta = r.status ? JSON.stringify({ kind: "user_text", text: "t", context: { status: r.status, items: [] } }) : JSON.stringify({ kind: "continue" });
    req.run(r.id, r.conv, r.seq, r.at, r.endpoint ?? "messages", r.origin ?? "client", r.purpose ?? null, r.model, r.model, r.stream ?? 1, delta, i, o, cr, cw, r.cost ?? null, r.fb ?? null, r.switched ?? null);
    meta.run(r.id, r.run, r.ok ?? 1, r.profile ?? null, r.routeSource ?? null, r.kind ?? "anthropic", r.translated ?? 0, r.fault ?? null, r.commons ?? null, r.identity ?? null, r.route ?? null, r.context ?? null, r.status ?? null);
  };
  const T = (h: string) => `2026-10-01T${h}:00Z`;
  // agent (cv_a): sonnet, anthropic usage
  add({ id: "a1", conv: "cv_a", seq: 1, at: T("10:00"), model: "sonnet", run: "run_a", usage: [1000, 100, 0, 2000], fb: 100, commons: 10, identity: 1, route: 2, context: 5, status: "ok" });
  add({ id: "a2", conv: "cv_a", seq: 2, at: T("10:01"), model: "sonnet", run: "run_b", usage: [200, 100, 2000, 300], fb: 300, commons: 20, identity: 2, route: 1, routeSource: "alias" });
  add({ id: "a3", conv: "cv_a", seq: 3, at: T("10:02"), model: "sonnet", run: "run_b", usage: [300, 50, 100, 2500], fb: 200, commons: 30, identity: 3, route: 1, context: 7, status: "timeout", routeSource: "alias", switched: "haiku", translated: 1 });
  add({ id: "a4", conv: "cv_a", seq: 4, at: T("10:03"), model: "sonnet", run: "run_b" }); // aborted stream: NULL usage
  add({ id: "a5", conv: "cv_a", seq: 5, at: T("10:04"), model: "sonnet", run: "run_b", ok: 0 }); // upstream error
  add({ id: "c1", conv: "cv_a", seq: 6, at: T("10:05"), model: "haiku", run: "run_b", origin: "commons", purpose: "reflection", usage: [1000, 100, 0, 0], stream: 0 });
  // librechat (cv_lc): an OpenAI-kind chat row, a side call, two request-path embeddings (one timed out)
  add({ id: "lc1", conv: "cv_lc", seq: 1, at: T("11:00"), model: "gpt", run: "run_a", endpoint: "chat_completions", kind: "openai", usage: [1000, 200, 400, null], fb: 400, commons: 40, identity: 1, route: 1, context: 3, profile: "librechat", status: "cached" });
  add({ id: "lc2", conv: "cv_lc", seq: 2, at: T("11:01"), model: "gpt", run: "run_a", endpoint: "chat_completions", kind: "openai", purpose: "side", usage: [100, 10, null, null], fb: 1000, profile: "librechat" });
  add({ id: "c2", conv: "cv_lc", seq: 3, at: T("11:02"), model: "gpt", run: "run_a", endpoint: "embeddings", kind: "openai", origin: "commons", purpose: "embedding", usage: [500, null, null, null], stream: 0 });
  add({ id: "c3", conv: "cv_lc", seq: 4, at: T("11:03"), model: "gpt", run: "run_a", endpoint: "embeddings", kind: "openai", origin: "commons", purpose: "embedding", ok: 0, stream: 0 });
  // openwebui (cv_ow): an unpriced model, not streamed, translated with a parse fault
  add({ id: "ow1", conv: "cv_ow", seq: 1, at: T("12:00"), model: "mystery", run: "run_b", usage: [10, 10, 0, 0], fb: 600, stream: 0, commons: 350, identity: 4, route: 3, context: 300, profile: "openwebui", status: "empty", translated: 1, fault: "stream.parse" });
  // the judge in cv_commons with a provider-reported cost
  add({ id: "c4", conv: "cv_commons", seq: 1, at: T("13:00"), model: "haiku", run: "run_b", origin: "commons", purpose: "judge", cost: 0.01, stream: 0 });
  // the week before: one sonnet row with a high cache share and a fast first byte
  add({ id: "p1", conv: "cv_prev", seq: 1, at: "2026-09-28T10:00:00Z", model: "sonnet", run: "run_a", usage: [100, 10, 900, 0], fb: 100 });

  const turn = db.prepare("insert into turns(id, conversation_id, idx, started_seq, prompt_text, status) values (?, ?, ?, ?, ?, ?)");
  turn.run("t1", "cv_a", 1, 1, "deploy it", "completed");
  turn.run("t2", "cv_a", 2, 3, "again", "abandoned");
  turn.run("t3", "cv_lc", 1, 1, "hello there", "open"); // open since Oct 1: stale
  turn.run("t5", "cv_lc", 2, 99, "what about tomorrow", "completed"); // no request at seq 99: not a turn start in any metric
  turn.run("t4", "cv_ow", 1, 1, "hello there", "completed");
  turn.run("t6", "cv_lc2", 1, 99, "and later?", "completed");
  turn.run("t7", "cv_lc3", 1, 99, "good morning again", "completed");
  turn.run("t8", "cv_ow2", 1, 99, "hi", "completed");
  turn.run("t9", "cv_ow3", 1, 99, "hi", "completed");
  // M10.6: the turn each agent row belongs to (TurnTracker writes it; side and own rows have none)
  db.exec("update requests set turn_id = case when id in ('a1', 'a2') then 't1' when id in ('a3', 'a4', 'a5') then 't2' when id = 'lc1' then 't3' when id = 'ow1' then 't4' end where origin = 'client' and purpose is null");
  const item = db.prepare("insert into context_items(request_id, memory_id, rank, score, cosine, keyword, injected) values (?, ?, ?, 1, 0.5, 0, ?)");
  item.run("a1", "mem_x1", 1, 1);
  item.run("a1", "mem_x2", 2, 1);
  item.run("a1", "mem_x3", 3, 0); // below the floor
  const tool = db.prepare("insert into tool_calls(request_id, tool_use_id, name, result_request_id) values (?, ?, 'Bash', ?)");
  tool.run("a1", "tu1", "a2"); // joined
  tool.run("a2", "tu2", null); // a later request exists: unjoined
  tool.run("ow1", "tu3", null); // the conversation's last request: still pending, not counted
  // M10.6: names, result size and error flag (tu1's result is over the 30,000 default); request shapes, names written only on change (a2: unchanged)
  db.exec(`update tool_calls set name = 'search_web', result_chars = 40000, result_error = 1 where tool_use_id = 'tu1';
    update tool_calls set name = 'fetch_url' where tool_use_id = 'tu3';
    update request_meta set tools_offered = 4, tools_bytes = 4000, tools_names = 'Bash,fetch_url,search_web,todo' where request_id = 'a1';
    update request_meta set tools_offered = 4, tools_bytes = 4000 where request_id = 'a2';
    update request_meta set tools_offered = 2, tools_bytes = 800, tools_names = 'fetch_url,search_web' where request_id = 'lc1';`);

  const ev = db.prepare("insert into events(id, at, run_id, kind, code, owner, request_id, json) values (?, ?, 'run_b', ?, ?, ?, ?, ?)");
  ev.run("e1", T("10:04"), "error", "upstream.http_529", "provider", "a5", null); // a5's error: owner provider
  ev.run("e2", T("14:00"), "refusal", "invalid_json", "client", null, null);
  ev.run("e3", T("14:01"), "auth", "auth", "client", null, null);
  ev.run("e4", T("14:02"), "error", "context.failed", "commons", null, null);
  ev.run("e5", T("10:00"), "error", "record.context_items_failed", "commons", "a1", null); // a1 succeeded: counts once, as commons
  ev.run("e6", T("15:00"), "error", "memory.promote_failed", "commons", null, null); // the worker, not the request path
  ev.run("e7", T("15:00"), "maintenance", "maintenance.failed", null, null, null);
  ev.run("e8", T("16:00"), "dashboard.timing", "GET /overview", null, null, JSON.stringify({ ms: 100 }));
  ev.run("e9", T("16:01"), "dashboard.timing", "GET /overview", null, null, JSON.stringify({ ms: 120 }));
  ev.run("e10", T("16:02"), "dashboard.timing", "GET /inbox", null, null, JSON.stringify({ ms: 400 }));

  const rr = db.prepare(`insert into reflection_runs(id, conversation_id, at, from_turn, to_turn, turns, memories_returned, saved, unchanged, failed, parse_ok, attempts, failure, model, ms)
    values (?, ?, ?, 1, 2, 2, 2, ?, 0, ?, 1, 1, ?, 'haiku', 10)`);
  rr.run("r1", "cv_a", T("18:00"), 2, 0, null);
  rr.run("r2", "cv_a", T("18:01"), 0, 0, "parse");
  rr.run("r3", "cv_lc", T("18:02"), 1, 1, null); // partial
  rr.run("r4", "cv_lc", T("18:03"), 0, 0, "call");
  rr.run("r5", "cv_ow", T("18:04"), 0, 1, "save");
  const sd = db.prepare("insert into save_decisions(id, at, run_id, source, reflection_run_id, outcome, judge, judge_ms) values (?, ?, 'run_b', 'reflection', 'r1', ?, ?, ?)");
  sd.run("d1", T("18:00"), "created", "not_asked", 0);
  sd.run("d2", T("18:00"), "updated", "same", 400);
  sd.run("d3", T("18:00"), "superseded", "conflict", 900);
  sd.run("d4", T("18:00"), "unchanged", "silent", 5000);
  sd.run("d5", T("18:00"), "invalid", null, null);
  sd.run("d6", T("18:00"), "failed", "silent", 5000);

  // audit rows from the store's own calls, one second apart
  let tick = 0;
  const store = new MemoryStore(db, (t) => t, () => new Date(Date.parse("2026-10-03T12:00:00Z") + tick++ * 1000).toISOString(), () => "2026-10-03");
  const reflected = (title: string, project: string | null = "alpha"): MemoryInput => ({ kind: "fact", title, content: `${title} content`, project, source_conversation_id: "cv_a" });
  const [m1, m2, m3, m4, m5, m6] = ["one", "two", "three", "four", "five", "six"].map((t, i) => store.insert(reflected(t, i === 4 ? "_unassigned" : "alpha"), null, "active", null, "reflection"));
  const m7 = store.insert({ kind: "fact", title: "seven", content: "typed by hand", project: "alpha" }, null, "active", null, "cli"); // not reflected
  store.insert({ kind: "fact", title: "eight", content: "waiting for triage", project: "_unassigned" }, null, "active", null, "cli");
  const { superseded } = store.supersede(m1!.id, reflected("one, newer"), null, "conflict", "reflection");
  store.restore(superseded.id, "cli"); // 1
  store.remove(m2!.id, "cli", "dashboard"); // 2
  store.undelete(m2!.id, "cli"); // 3
  store.correct(m3!.id, { content: "three, corrected" }, null, "2026-10-03", "correction"); // 4
  store.move(m4!.id, "beta", "cli"); // 5
  store.move(m5!.id, "alpha", "dashboard"); // triage: not counted
  store.remove(m6!.id, "expired", "maintenance"); // maintenance: never counted
  store.remove(m7.id, "cli", "cli"); // not a reflected memory

  const ann = db.prepare("insert into annotations(id, target_kind, target_id, label, status, created_at) values (?, ?, ?, ?, ?, ?)");
  ann.run("an1", "request", "a1", "bad_answer", "open", T("19:00"));
  ann.run("an2", "conversation", "cv_lc", "slow", "open", T("19:01"));
  ann.run("an3", "request", "a2", "bad_answer", "resolved", T("19:02"));
  ann.run("an4", "request", "a3", "other", "open", "2026-09-20T00:00:00Z"); // before the range

  db.prepare("insert into eval_runs(id, at, run_id, source, cases, passed) values ('ev1', '2026-10-02T00:00:00Z', 'run_a', 'cli', 1, 1), ('ev2', '2026-10-05T00:00:00Z', 'run_b', 'dashboard', 6, 1)").run();
  const res = db.prepare("insert into eval_results(eval_run_id, annotation_id, passed, detail_json) values (?, ?, ?, ?)");
  const arms = (withInput: number, without: number) => JSON.stringify({ label: "memory_baseline", with_memory: { usage_input: withInput }, without_memory: { usage_input: without } });
  res.run("ev1", "x1", 1, arms(1200, 1000)); // an older engine version: left out
  res.run("ev2", "y1", 1, arms(1500, 1000));
  res.run("ev2", "y2", 0, arms(1300, 1000));
  res.run("ev2", "y3", 0, arms(1200, 1000));
  res.run("ev2", "y4", null, arms(1100, 1000)); // same
  res.run("ev2", "y5", null, JSON.stringify({ label: "memory_baseline" })); // pending
  res.run("ev2", "z1", 1, JSON.stringify({ label: "missed_memory" }));
  // the metric reads the label from the annotation (schema v3); resolved and before the range, so no flag count moves
  for (const [id, label] of [["x1", "memory_baseline"], ["y1", "memory_baseline"], ["y2", "memory_baseline"], ["y3", "memory_baseline"], ["y4", "memory_baseline"], ["y5", "memory_baseline"], ["z1", "missed_memory"]])
    ann.run(id, "request", "a1", label, "resolved", "2026-09-01T00:00:00Z");
  return db;
}

const m = (db: DatabaseSync, name: string, group?: Parameters<(typeof METRICS)[string]>[2]) => METRICS[name]!(db, R, group);

test("spend: agent excludes side and commons rows; overhead split by purpose; unknown rows listed with reason; error rows separate", () => {
  const db = build();
  // a1 (run_a: in $3) = (1000×3 + 100×15 + 0×0.3 + 2000×3.75)/1e6 = 0.012
  // a2 (run_b: in $6) = (200×6 + 100×15 + 2000×0.3 + 300×3.75)/1e6 = 0.004425
  // a3 (run_b)        = (300×6 + 50×15 + 100×0.3 + 2500×3.75)/1e6 = 0.011955
  // lc1 (openai, F1: input 1000 − 400 cached) = (600×1 + 200×10 + 400×0.1)/1e6 = 0.00264
  // a4 (NULL usage), a5 (error), ow1 (no price): unknown, add nothing → 0.012 + 0.004425 + 0.011955 + 0.00264 = 0.03102
  expect(m(db, "agent_spend_usd").value).toBeCloseTo(0.03102, 12);
  // lc2: chat_completions with NULL cache fields priced as 0: (100×1 + 10×10)/1e6 = 0.0002
  expect(m(db, "side_spend_usd").value).toBeCloseTo(0.0002, 12);
  // c1 reflection (1000×1 + 100×5)/1e6 = 0.0015; c2 embedding 500×1/1e6 = 0.0005 (c3 failed: unknown); c4 judge reported 0.01 → 0.012
  const overhead = m(db, "overhead_spend_usd");
  expect(overhead.value).toBeCloseTo(0.012, 12);
  expect(overhead.groups).toEqual({ reflection: expect.closeTo(0.0015, 12), embedding: expect.closeTo(0.0005, 12), judge: expect.closeTo(0.01, 12) });
  expect(overhead.warn).toBe(true); // 0.012 / 0.03102 = 0.387 > 0.15
  // unknown: a4 (null_usage), ow1 (no_price); error rows a5 and c3 listed apart
  expect(m(db, "unknown_cost_rows")).toEqual({ value: 2, groups: { no_price: 1, null_usage: 1, error: 2 }, warn: true });
  // by profile: agent a1+a2+a3 = 0.02838; librechat lc1 = 0.00264; openwebui ow1 unknown = 0; cv_commons holds no agent row: n/a
  expect(m(db, "agent_spend_usd", "profile").groups).toEqual({ agent: expect.closeTo(0.02838, 12), commons: null, librechat: expect.closeTo(0.00264, 12), openwebui: 0 });
});

test("a price edit after a run does not move that run's spend (snapshot)", () => {
  const db = build();
  const before = m(db, "agent_spend_usd");
  // by version: 1.0 = a1 + lc1 = 0.01464; 2.0 = a2 + a3 = 0.01638 (a4, a5, ow1 unknown)
  expect(before.value).toBeCloseTo(0.03102, 12);
  expect(m(db, "agent_spend_usd", "version").groups).toEqual({ "1.0": expect.closeTo(0.01464, 12), "2.0": expect.closeTo(0.01638, 12) });
  // a later run with sonnet at $100 input and a priced "mystery" model: no earlier row moves
  db.prepare("insert into engine_runs(id, kind, command, started_at, version, git_sha, config_hash, price_json) values ('run_c', 'serve', null, '2026-10-08T00:00:00Z', '3.0', null, '', ?)")
    .run(JSON.stringify({ sonnet: { in: 100, out: 100, cache_read: 100, cache_write: 100 }, mystery: { in: 1, out: 1, cache_read: 1, cache_write: 1 } }));
  expect(m(db, "agent_spend_usd").value).toBeCloseTo(0.03102, 12);
  expect(m(db, "unknown_cost_rows").groups!.no_price).toBe(1);
});

test("cache_read_share per kind: anthropic and openai formulas; never averaged", () => {
  const db = build();
  // anthropic agent rows with usage: a1 (1000, cr 0, cw 2000), a2 (200, 2000, 300), a3 (300, 100, 2500), ow1 (10, 0, 0)
  //   sonnet: (0 + 2000 + 100) / (3000 + 2500 + 2900) = 2100 / 8400 = 0.25; mystery: 0 / 10 = 0
  // openai: lc1 cache_read / usage_input = 400 / 1000 = 0.4 (prompt_tokens already holds the cached part)
  const v = m(db, "cache_read_share");
  expect(v.value).toBeNull(); // two kinds: never averaged
  expect(v.reason).toMatch(/never averaged/);
  expect(v.groups).toEqual({ sonnet: 0.25, gpt: 0.4, mystery: 0 });
  // the week before: p1 sonnet 900 / (100 + 900 + 0) = 0.9 → a 65-point drop > 10
  expect(v.warn).toBe(true);
  // one kind per profile here, so each has a value: agent (sonnet) 0.25, librechat (gpt) 0.4, openwebui (mystery) 0; commons: no agent row
  expect(m(db, "cache_read_share", "profile").groups).toEqual({ agent: 0.25, commons: null, librechat: 0.4, openwebui: 0 });
});

test("cache_breaks on consecutive requests of one conversation and model", () => {
  const db = build();
  // cv_a sonnet: a1 → a2 (cache_read rises), a2 → a3 (100 < 2000 / 2 while the prompt grows 2500 → 2900): one break; c1 is an own call
  expect(m(db, "cache_breaks")).toEqual({ value: 1, warn: true });
  // a haiku row between a2 and a3 of another model does not reset sonnet's chain
  db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, usage_input, usage_output, cache_read, cache_write, duration_ms)
    values ('h1', 'cv_a', 7, '2026-10-01T10:06:00Z', 'messages', 'client', 'haiku', 'haiku', 'p', 1, 5000, 1, 0, 0, 1)`).run();
  db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values ('h1', 'run_b', 1, 'anthropic')").run();
  expect(METRICS.cache_breaks!(db, R).value).toBe(1);
});

test("latency, context, embedding, switch, translation and tool-call metrics from their columns", () => {
  const db = build();
  // successful streamed client rows' first byte: a1 100, a2 300, a3 200, lc1 400, lc2 1000 (ow1 not streamed, a5 failed)
  // nearest rank: p50 = sorted[ceil(2.5) − 1] = 300; p95 = sorted[ceil(4.75) − 1] = 1000
  expect(m(db, "upstream_ttfb_ms_p50")).toEqual({ value: 300 });
  // 30-day median adds p1 (100): [100, 100, 200, 300, 400, 1000] → sorted[2] = 200; 1000 > 1.5 × 200
  expect(m(db, "upstream_ttfb_ms_p95")).toEqual({ value: 1000, warn: true });
  // commons_ms + first byte: 110, 320, 230, 440 (lc2 has no commons_ms) → p95 = 440
  expect(m(db, "client_ttfb_ms_p95")).toEqual({ value: 440 });
  // commons_ms 10, 20, 30, 40, 350 → 350 > 300; parts p95: identity [1,2,3,1,4] → 4, route [2,1,1,1,3] → 3, context [5,7,3,300] → 300
  expect(m(db, "commons_added_ms_p95")).toEqual({ value: 350, groups: { identity: 4, route: 3, context: 300 }, warn: true });
  expect(m(db, "context_ms_p95")).toEqual({ value: 300 });
  // a failed dashboard preview embedding (cv_dashboard) is overhead, not the request path: left out
  db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_dashboard', 'commons', 'commons', '2026-10-01T11:04:00Z', '2026-10-01T11:04:00Z')").run();
  db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream, duration_ms)
    values ('d1', 'cv_dashboard', 1, '2026-10-01T11:04:00Z', 'embeddings', 'commons', 'embedding', 'gpt', 'gpt', 'openai', 0, 1)`).run();
  db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values ('d1', 'run_a', 0, 'openai')").run();
  // request-path embeddings c2 (ok), c3 (failed) → 1 / 2
  expect(m(db, "embed_timeout_rate")).toEqual({ value: 0.5, warn: true });
  // alias requests a2, a3; a3 switched → 1 / 2
  expect(m(db, "switch_rate")).toEqual({ value: 0.5 });
  // translated a3, ow1; ow1 has a parse fault → 1 / 2
  expect(m(db, "translation_fault_rate")).toEqual({ value: 0.5, warn: true });
  // tool calls tu1 (joined), tu2 (unjoined, later request a3), tu3 (pending, no later request) → 1 / 3
  expect(m(db, "unjoined_tool_call_share")).toEqual({ value: 1 / 3, warn: true });
  // timed dashboard calls 100, 120, 400 → p95 = sorted[ceil(2.85) − 1] = 400
  expect(m(db, "dashboard_api_ms_p95")).toEqual({ value: 400, warn: true });
});

test("error_rate by owner counts refusal events in numerator and denominator", () => {
  const db = build();
  // client rows: a1–a5, lc1, lc2, ow1 = 8; refusals: invalid_json, auth = 2 → denominator 10
  // errors: a5 (owner provider, from its event), 2 refusals (client), context.failed and record.context_items_failed on a1 (commons) = 5
  // memory.promote_failed is the worker's, maintenance.failed is not an error: neither counts
  expect(m(db, "error_rate")).toEqual({ value: 0.5, groups: { client: 0.2, provider: 0.1, commons: 0.2, unknown: 0 }, warn: true });
});

test("turns, context items and flags", () => {
  const db = build();
  // turn starts with a status: a1 ok, a3 timeout, lc1 cached, ow1 empty → (timeout + error) / 4 = 0.25
  expect(m(db, "context_status_split")).toEqual({ value: 0.25, groups: { ok: 0.25, cached: 0.25, empty: 0.25, timeout: 0.25, error: 0, skipped: 0, budget: 0 }, warn: true });
  // fresh retrievals a1 (2 injected), ow1 (0) → 1
  expect(m(db, "injected_per_turn")).toEqual({ value: 1 });
  // a1's items: 1 of 3 below the floor
  expect(m(db, "below_floor_share")).toEqual({ value: 1 / 3 });
  // turns with a request at their start: t1, t2 (abandoned), t3, t4 → 1 / 4; t3 open since Oct 1 → stale
  expect(m(db, "abandoned_turn_share")).toEqual({ value: 0.25 });
  expect(m(db, "stale_open_turns")).toEqual({ value: 1, warn: true });
  // open flags created in range: an1 bad_answer, an2 slow → 2 per 4 turns = 50 per 100; an3 resolved, an4 before the range
  expect(m(db, "flag_rate")).toEqual({ value: 50, groups: { bad_answer: 25, slow: 25 } });
  // _unassigned active: "eight" (five moved out) → 1, under 20
  expect(m(db, "unassigned_queue")).toEqual({ value: 1, warn: false });
});

test("save decisions: judge_silent_rate, judge_ms_p95, save_outcome_mix", () => {
  const db = build();
  // asked: d2 same, d3 conflict, d4 silent, d6 silent (d1 not_asked, d5 no judge) → 2 / 4; judge_ms [400, 900, 5000, 5000] → p95 5000
  expect(m(db, "judge_silent_rate")).toEqual({ value: 0.5, warn: true });
  expect(m(db, "judge_ms_p95")).toEqual({ value: 5000 });
  const sixth = 1 / 6;
  expect(m(db, "save_outcome_mix")).toEqual({ value: 6, groups: { created: sixth, updated: sixth, unchanged: sixth, superseded: sixth, scheduled: 0, invalid: sixth, failed: sixth } });
});

test("memory_correction_rate counts cli, dashboard and correction sources; reflection and maintenance never; moves out of _unassigned never (review point 1)", () => {
  const db = build();
  // on reflected memories: restore (cli), delete (dashboard), undelete (cli), correction, move alpha → beta (cli) = 5 actions
  // not counted: the reflection supersede, the move out of _unassigned, the maintenance remove, the cli delete of a typed memory
  // Σ saved by reflection runs in range: r1 2 + r3 1 = 3 → 5 / 3
  expect(m(db, "memory_correction_rate")).toEqual({ value: 5 / 3, warn: true });
  expect(m(db, "memory_yield")).toEqual({ value: 1.5 }); // successful runs r1 (2), r3 (1)
});

test("reflection_failure_rate splits parse / save / call / partial", () => {
  const db = build();
  // r1 ok, r2 parse, r3 partial (failed 1, no failure), r4 call, r5 save → 4 / 5
  expect(m(db, "reflection_failure_rate")).toEqual({ value: 0.8, groups: { parse: 0.2, save: 0.2, call: 0.2, partial: 0.2 }, warn: true });
  expect(m(db, "reflection_failure_rate", "profile").groups).toEqual({ agent: 0.5, librechat: 1, openwebui: 1 }); // cv_a r1 ok r2 parse; cv_lc r3, r4; cv_ow r5
});

test("conversation_splits: trimmed history and date-variable system prompt; first_message_collisions per profile", () => {
  const db = build();
  // cv_lc2 opens with cv_lc's second turn 1 h after it (trimmed); cv_lc3 opens with cv_lc's first text but mid-history 20 h after it (date);
  // cv_ow3 shares cv_ow2's first text yet starts at it: a collision, not a split
  expect(m(db, "conversation_splits")).toEqual({ value: 2, warn: true });
  expect(m(db, "conversation_splits", "profile").groups).toEqual({ librechat: 2, openwebui: 0 });
  // same first text within a profile: cv_lc + cv_lc3 (librechat), cv_ow2 + cv_ow3 (openwebui); cv_ow's "hello there" is another profile's
  expect(m(db, "first_message_collisions", "profile")).toEqual({ value: 4, groups: { librechat: 2, openwebui: 2 } });
});

test("M10.6 §4: cost per turn and conversation, input tokens, base overhead, requests per turn, model spend share", () => {
  const db = build();
  // turns started in range: t1 = a1 + a2 = 0.012 + 0.004425; t3 = lc1 + the side call lc2 in its span = 0.00264 + 0.0002;
  // t2 holds a4 (NULL usage) and t4 ow1 (no price): left out and counted, never priced as 0
  expect(m(db, "cost_per_turn_usd_p50")).toEqual({ value: expect.closeTo(0.00284, 12), reason: "2 turns left out: a row with unknown cost" });
  expect(m(db, "cost_per_turn_usd_p95").value).toBeCloseTo(0.016425, 12);
  // conversations started in range with rows: cv_a (a4 unknown), cv_ow (unknown), cv_lc = lc1 + lc2 (own calls c2, c3 are not client rows)
  expect(m(db, "cost_per_conversation_usd_p95")).toEqual({ value: expect.closeTo(0.00284, 12), reason: "2 conversations left out: a row with unknown cost" });
  // agent rows with usage: a1 3000, a2 2500, a3 2900, lc1 1000 (openai: prompt tokens hold the cached part), ow1 10
  expect(m(db, "agent_input_tokens_p50").value).toBe(2500);
  expect(m(db, "agent_input_tokens_p95").value).toBe(3000);
  // first agent row per conversation: a1 3000, lc1 1000, ow1 10
  expect(m(db, "base_overhead_tokens_p50").value).toBe(1000);
  // agent rows per turn: t1 2, t2 3, t3 1, t4 1
  expect(m(db, "requests_per_turn_p50").value).toBe(1);
  expect(m(db, "requests_per_turn_p95")).toEqual({ value: 3, warn: false });
  expect(metric(db, "requests_per_turn_p95", R, undefined, { requests_per_turn_p95: 2 }).warn).toBe(true);
  // known agent spend 0.03102: sonnet 0.02838, gpt 0.00264, mystery unpriced 0
  const share = m(db, "model_spend_share");
  expect(share.groups).toEqual({ gpt: expect.closeTo(0.00264 / 0.03102, 8), mystery: 0, sonnet: expect.closeTo(0.02838 / 0.03102, 8) });
  expect(sum(Object.values(share.groups!) as number[])).toBeCloseTo(1, 8);
  expect(share.value).toBe(share.groups!.sonnet);
  // grouped by the turn's start: whole turns per key
  expect(m(db, "requests_per_turn_p95", "profile").groups).toEqual({ agent: 3, librechat: 1, openwebui: 1 });
});

test("M10.6 §4: tool overhead, per-tool size and errors, oversized results, unused tools, searches per turn", () => {
  const db = build();
  // agent rows with tools_bytes and usage: a1 4000/4 over 3000, a2 1000 over 2500, lc1 200 over 1000; ow1 and a3 were recorded before M10.6
  expect(m(db, "tool_def_share").value).toBeCloseTo(2200 / 6500, 12);
  expect(m(db, "tools_offered_mean").value).toBeCloseTo(10 / 3, 12);
  const before: Range = { from: "2026-09-28", to: "2026-09-28", tz: "UTC" }; // p1 only
  expect(METRICS.tool_def_share!(db, before)).toEqual({ value: null, reason: "recorded before M10.6" });
  expect(METRICS.tools_offered_mean!(db, before).reason).toBe("recorded before M10.6");
  expect(m(db, "tool_calls_by_name")).toEqual({ value: 3, groups: { Bash: 1, fetch_url: 1, search_web: 1 } });
  // only tu1 has a result (tu2 unjoined, tu3 pending)
  expect(m(db, "tool_result_chars_p95")).toEqual({ value: 40000, groups: { search_web: 40000 } });
  expect(m(db, "tool_error_rate")).toEqual({ value: 1, groups: { search_web: 1 }, warn: true });
  expect(m(db, "oversized_tool_results")).toEqual({ value: 1, warn: true }); // 40,000 > the 30,000 default
  expect(metric(db, "oversized_tool_results", R, undefined, undefined, undefined, { tool_result_warn_chars: 50000, search_tools: ["search_web"] })).toEqual({ value: 0, warn: false });
  // offered {Bash, fetch_url, search_web, todo}, called {search_web, Bash, fetch_url}
  expect(m(db, "tool_unused_share").value).toBe(1 / 4);
  // names written before the range and NULL in it still count: a conversation whose first request set them on Sep 30, its next in range unchanged
  db.exec(`insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_t', 'cv_t', 'other', '2026-09-30T10:00:00Z', '2026-10-02T10:00:00Z');
    insert into requests(id, conversation_id, seq, at, endpoint, requested_model, served_model, served_provider, stream, duration_ms) values
      ('t_1', 'cv_t', 1, '2026-09-30T10:00:00Z', 'messages', 'sonnet', 'sonnet', 'p', 1, 1), ('t_2', 'cv_t', 2, '2026-10-02T10:00:00Z', 'messages', 'sonnet', 'sonnet', 'p', 1, 1);
    insert into request_meta(request_id, run_id, ok, provider_kind, tools_offered, tools_names) values ('t_1', 'run_b', 1, 'anthropic', 2, 'Bash,old_tool'), ('t_2', 'run_b', 1, 'anthropic', 2, null);`);
  expect(m(db, "tool_unused_share").value).toBe(2 / 5); // + old_tool, never called
  // per turn, calls to search_tools by the turn's agent rows: t1 1 (tu1), t2 0, t3 0, t4 0 (fetch_url is not a search tool by default)
  expect(m(db, "searches_per_turn_p95")).toEqual({ value: 1, warn: false });
  expect(metric(db, "searches_per_turn_p95", R, undefined, undefined, undefined, { tool_result_warn_chars: 30000, search_tools: ["nothing"] }).value).toBe(0);
});

test("group config splits agent_spend_usd by config_hash", () => {
  const db = build();
  db.exec("update engine_runs set config_hash = 'cfg_a' where id = 'run_a'; update engine_runs set config_hash = 'cfg_b' where id = 'run_b'");
  // run_a: a1 + lc1 = 0.01464; run_b: a2 + a3 = 0.01638 (a4, a5, ow1 unknown)
  expect(m(db, "agent_spend_usd", "config").groups).toEqual({ cfg_a: expect.closeTo(0.01464, 12), cfg_b: expect.closeTo(0.01638, 12) });
});

test("every metric: n/a with a reason on an empty db; group=version splits by engine run version", () => {
  const empty = openDb(":memory:");
  expect(Object.keys(METRICS).sort()).toEqual([
    "abandoned_turn_share", "agent_input_tokens_p50", "agent_input_tokens_p95", "agent_spend_usd", "base_overhead_tokens_p50", "below_floor_share", "cache_breaks", "cache_read_share", "candidates_admitted", "candidates_extracted",
    "client_ttfb_ms_p95", "commons_added_ms_p95", "context_ms_p95", "context_status_split", "conversation_splits", "cost_per_conversation_usd_p50", "cost_per_conversation_usd_p95",
    "cost_per_turn_usd_p50", "cost_per_turn_usd_p95", "dashboard_api_ms_p95", "embed_success_rate", "embed_timeout_rate", "error_rate", "first_message_collisions", "flag_rate", "injected_per_turn",
    "judge_ms_p95", "judge_silent_rate", "memory_baseline_win_rate", "memory_correction_rate", "memory_yield", "model_spend_share", "overhead_spend_usd", "oversized_tool_results", "promote_failures", "redactions_per_day",
    "reflection_failure_rate", "reflections_run", "requests_per_turn_p50", "requests_per_turn_p95", "save_outcome_mix", "searches_per_turn_p95", "side_spend_usd", "stale_open_turns", "switch_rate",
    "tool_calls_by_name", "tool_def_share", "tool_error_rate", "tool_result_chars_p95", "tool_unused_share", "tools_offered_mean", "translation_fault_rate", "turns_detected",
    "unassigned_queue", "unjoined_tool_call_share", "unknown_cost_rows", "upstream_ttfb_ms_p50", "upstream_ttfb_ms_p95",
  ]);
  for (const [name, f] of Object.entries(METRICS)) {
    const v = f(empty, R);
    expect(v.value, name).toBeNull();
    expect(v.reason, name).toEqual(expect.any(String));
    expect(v.warn ?? false, name).toBe(false);
  }
  const db = build();
  // commons_ms by version: 1.0 a1 10, lc1 40 → p95 40; 2.0 a2 20, a3 30, ow1 350 → 350
  expect(m(db, "commons_added_ms_p95", "version").groups).toEqual({ "1.0": 40, "2.0": 350 });
  // error_rate by version: 1.0 a1, lc1, lc2 (3 rows, no error); 2.0 a2–a5, ow1 (5 rows) + events of run_b: 2 refusals, a5, context.failed, a1's item failure → 5 / 7
  expect(m(db, "error_rate", "version").groups).toEqual({ "1.0": 0, "2.0": 5 / 7 });
});

test("warn flags at each default threshold; config override applies", () => {
  const db = build();
  // at exactly the threshold there is no warning (warn when over it)
  expect(metric(db, "commons_added_ms_p95", R, undefined, { commons_added_ms_p95: 350 }).warn).toBe(false);
  expect(metric(db, "commons_added_ms_p95", R, undefined, { commons_added_ms_p95: 349 }).warn).toBe(true);
  expect(metric(db, "unassigned_queue", R).warn).toBe(false); // 1 ≤ 20
  expect(metric(db, "unassigned_queue", R, undefined, { unassigned_queue: 0 }).warn).toBe(true);
  expect(metric(db, "embed_timeout_rate", R, undefined, { embed_timeout_rate: 0.5 }).warn).toBe(false);
  expect(metric(db, "overhead_spend_usd", R, undefined, { overhead_spend_usd: 0.5 }).warn).toBe(false); // 0.387 ≤ 0.5
  // every default threshold names a metric; metrics without one carry no warn
  for (const name of Object.keys(DEFAULT_THRESHOLDS)) expect(METRICS[name], name).toBeDefined();
  for (const name of ["agent_spend_usd", "switch_rate", "memory_yield", "flag_rate"]) expect(m(db, name).warn, name).toBeUndefined();
  // cached 60 s per (name, range, tz, group, thresholds): a new row does not show until then
  const first = metric(db, "save_outcome_mix", R);
  db.prepare("insert into save_decisions(id, at, run_id, source, outcome) values ('d7', '2026-10-01T18:00:00Z', 'run_b', 'cli', 'created')").run();
  expect(metric(db, "save_outcome_mix", R)).toBe(first);
  expect(METRICS.save_outcome_mix!(db, R).value).toBe(7);
});

test("memory_baseline_win_rate over the latest version's verdicts only: better/all, worse/all, mean extra input tokens; warn when worse > better; same and pending excluded from the verdict counts", () => {
  const db = build();
  // version 2.0 (ev2, the latest): verdicts y1 better, y2 worse, y3 worse → better 1/3, worse 2/3; y4 same and y5 pending carry none
  // extra input tokens over cases with both arms: y1 500, y2 300, y3 200, y4 100 → 275; ev1's x1 (version 1.0) and z1 (missed_memory) left out
  expect(m(db, "memory_baseline_win_rate")).toEqual({ value: 1 / 3, groups: { better: 1 / 3, worse: 2 / 3, extra_input_tokens: 275 }, warn: true });
  db.prepare("update eval_results set passed = 1 where annotation_id in ('y2', 'y3')").run();
  expect(METRICS.memory_baseline_win_rate!(db, R)).toEqual({ value: 1, groups: { better: 1, worse: 0, extra_input_tokens: 275 }, warn: false });
});

test("§5 redactions_per_day: Σ request_meta.redactions per local day over the range, NULL (legacy) rows left out; promote_failures counts memory.promote_failed, never maintenance.failed", () => {
  const db = build();
  expect(m(db, "redactions_per_day")).toEqual({ value: null, reason: expect.any(String) }); // the seeded rows carry no count (pre-M6 shape)
  const set = db.prepare("update request_meta set redactions = ? where request_id = ?");
  set.run(2, "a1"); // Oct 1, agent
  set.run(3, "lc1"); // Oct 1, librechat
  set.run(0, "ow1"); // Oct 1, openwebui: a count of 0 is a count
  set.run(5, "p1"); // Sep 28: outside the range
  const days = Object.fromEntries(["01", "02", "03", "04", "05", "06", "07"].map((d) => [`2026-10-${d}`, 0]));
  expect(METRICS.redactions_per_day!(db, R)).toEqual({ value: 5 / 7, groups: { ...days, "2026-10-01": 5 } });
  expect(METRICS.redactions_per_day!(db, R, "profile").groups).toEqual({ agent: 2 / 7, librechat: 3 / 7, openwebui: 0 }); // cv_commons rows carry no count: no key
  expect(METRICS.redactions_per_day!(db, { from: "2026-09-28", to: "2026-10-01", tz: "UTC" }).groups).toEqual({ "2026-09-28": 5, "2026-09-29": 0, "2026-09-30": 0, "2026-10-01": 5 });
  // e6 (memory.promote_failed) counts; e7 (maintenance.failed, the same failure) does not; warn over 0
  expect(m(db, "promote_failures")).toEqual({ value: 1, warn: true });
  expect(METRICS.promote_failures!(db, { from: "2026-10-02", to: "2026-10-07", tz: "UTC" })).toEqual({ value: null, reason: expect.any(String), warn: false }); // no pass recorded
  db.prepare("insert into events(id, at, run_id, kind, code, json) values ('e11', '2026-10-02T03:00:00Z', 'run_b', 'maintenance', 'maintenance.done', '{}')").run();
  expect(METRICS.promote_failures!(db, { from: "2026-10-02", to: "2026-10-07", tz: "UTC" })).toEqual({ value: 0, warn: false });
});

test("§8 warning windows hold whatever the range: overhead over 7 d, memory_correction_rate over 30 d, cache_read_share week over week", () => {
  const db = build();
  const at = (from: string, to: string): Range => ({ from, to, tz: "UTC" });
  // overhead: the 30 days to Oct 20 hold the Oct 1 rows (0.012), but the 7 days to Oct 20 hold none → no warning; to Oct 7 → 0.387 > 0.15
  const late = METRICS.overhead_spend_usd!(db, at("2026-09-21", "2026-10-20"));
  expect(late.value).toBeCloseTo(0.012, 12);
  expect(late.warn).toBe(false);
  expect(METRICS.overhead_spend_usd!(db, at("2026-09-08", "2026-10-07")).warn).toBe(true);
  // correction: Oct 3 alone has the five actions but no reflection save (n/a); its 30 days (Sep 4 – Oct 3) hold r1 + r3 = 3 saved → 5 / 3 > 0.2
  const day = METRICS.memory_correction_rate!(db, at("2026-10-03", "2026-10-03"));
  expect(day.value).toBeNull();
  expect(day.warn).toBe(true);
  // cache: over 30 days to Oct 7 the value mixes kinds (null), but the warning compares Oct 1–7 with Sep 24–30: sonnet 0.9 → 0.25, 65 points
  // (month over month, Aug 9 – Sep 7 holds no row and would never warn)
  const month = METRICS.cache_read_share!(db, at("2026-09-08", "2026-10-07"));
  expect(month.groups!.sonnet).toBeCloseTo(3000 / 9400, 12); // p1 is inside this range: (2100 + 900) / (8400 + 1000)
  expect(month.warn).toBe(true);
});

test("every metric equals its stage 3a value on the seeded metrics db (no definition change)", () => {
  // test/fixtures/metrics-stage3a.json holds what the stage 3b code (91573ee) computed from this db: every metric, ungrouped and by each group,
  // over the 7-day range in UTC and a 30-day range in Asia/Jerusalem, warnings at the default thresholds
  const ranges: Record<string, Range> = { r7: R, r30: { from: "2026-09-08", to: "2026-10-07", tz: "Asia/Jerusalem" } };
  const all = (db: DatabaseSync) =>
    Object.fromEntries(Object.entries(ranges).map(([k, r]) => [k, Object.fromEntries(Object.keys(METRICS).map((n) => [n,
      Object.fromEntries((["none", "version", "profile", "model", "project"] as const).map((g) => [g, metric(db, n, r, g === "none" ? undefined : g)]))]))]));
  const now = JSON.parse(JSON.stringify(all(build())));
  // the two metrics added by the M6 closing fixes and memory Stage 1's five sensors did not exist then (their own tests compute them by hand)
  const later = ["promote_failures", "redactions_per_day", "turns_detected", "reflections_run", "candidates_extracted", "candidates_admitted", "embed_success_rate"];
  for (const r of Object.values(now) as Record<string, unknown>[]) for (const n of later) delete r[n];
  const golden = JSON.parse(readFileSync("test/fixtures/metrics-stage3a.json", "utf8"));
  // the one change: stale_open_turns reads open turns only (stage 3c), so a group key with no open turn is absent where it showed 0
  for (const r of Object.values(golden) as Record<string, Record<string, { groups?: Record<string, number> }>>[])
    for (const v of Object.values(r.stale_open_turns!)) if (v.groups) v.groups = Object.fromEntries(Object.entries(v.groups).filter(([, n]) => n !== 0));
  expect(now).toEqual(golden);
}, 20_000);

test("rollup equivalence: every metric, overview, cost, models and errors answer equals the no-rollup answer on seeded data with NULL usage, mixed kinds, price snapshots and Asia/Jerusalem across DST", () => {
  /** The metrics db plus agent rows and an error on both sides of Israel's spring change (2026-03-27 02:00 +02:00 → 03:00 +03:00), NULL usage among them. */
  const make = () => {
    const db = build();
    const dst: [string, number | null, number][] = [["2026-03-26T21:30:00.000Z", 100, 1], ["2026-03-26T23:59:00.000Z", null, 1], ["2026-03-27T00:30:00.000Z", 300, 1], ["2026-03-27T21:10:00.000Z", 400, 0]];
    dst.forEach(([at, input, ok], i) => row(db, `dst${i}`, 100 + i, at, input, ok));
    db.prepare("insert into events(id, at, run_id, kind, code, owner, request_id) values ('ev_dst', '2026-03-27T00:31:00.000Z', 'run_b', 'error', 'upstream.http_500', 'provider', 'dst3')").run();
    db.prepare("update conversations set project = null where id = 'cv_prev'").run(); // a client conversation without a project yet (the fixed cv_* ids are never patched)
    return db;
  };
  const row = (db: DatabaseSync, id: string, seq: number, at: string, input: number | null, ok: number) => {
    db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, usage_input, usage_output, cache_read, cache_write, first_byte_ms, duration_ms)
      values (?, 'cv_a', ?, ?, 'messages', 'client', 'sonnet', 'sonnet', 'p', 1, ?, ?, 0, 0, 100, 1)`).run(id, seq, at, input, input === null ? null : 10);
    db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind, commons_ms) values (?, 'run_b', ?, 'anthropic', 5)").run(id, ok);
  };
  const config = { clients: { librechat: {}, openwebui: {} }, data_dir: mkdtempSync(join(tmpdir(), "commons-rollup-")), dashboard: { storage_warn_gb: 10 }, models: [], providers: {}, aliases: {} } as unknown as Config;
  // UTC, Jerusalem over 30 days and across the change, and Kolkata (+05:30), whose days start on a half hour: those hours are read live
  const windows = [windowOf(R.from, R.to, R.tz), windowOf("2026-09-08", "2026-10-07", "Asia/Jerusalem"), windowOf("2026-03-25", "2026-03-28", "Asia/Jerusalem"), windowOf("2026-03-26", "2026-03-27", "Asia/Kolkata")];
  const clock = (k: string, v: unknown) => (k === "bytes_per_day" || k === "projected_bytes_30d" ? "(now)" : v); // storage divides by the time since the first request
  const answers = (db: DatabaseSync) =>
    JSON.stringify(windows.map((w) => {
      const r = { from: w.from, to: w.to, tz: w.tz };
      return {
        overview: q.overview(db, config, w), models: q.models(db, config, w), errors: q.errors(db, w),
        cost: (["day", "model", "provider", "profile", "project", "purpose"] as const).map((g) => q.cost(db, w, g)),
        metrics: Object.entries(METRICS).map(([n, f]) => [n, f(db, r), ...(["version", "profile", "model", "project"] as const).map((g) => f(db, r, g))]),
      };
    }), clock);
  const plain = make();
  const kept = make();
  q.keepHours(kept);
  const want = answers(plain);
  expect(answers(kept)).toBe(want); // the hours read and kept
  const reads: string[] = [];
  const KEPT = /r\.served_model as model, r\.served_provider|as injected|from events where kind in \('error', 'refusal', 'auth'\) and at >= \?/; // the sources kept by hour
  const prepare = kept.prepare.bind(kept);
  kept.prepare = ((sql: string) => {
    const st = prepare(sql);
    const all = st.all.bind(st);
    st.all = ((...a: string[]) => (KEPT.test(sql) && !sql.startsWith("select substr") && reads.push(`${a[0]} ${a[1]}`), all(...a))) as typeof st.all;
    return st;
  }) as typeof kept.prepare;
  expect(answers(kept)).toBe(want); // from the kept hours: only Kolkata's half hours are read again
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.filter((x) => !x.includes(":30:00.000Z"))).toEqual([]);
  kept.prepare = prepare;
  // a row written late into a kept hour (a request that ran past its hour): the hour's count changed, so it is read again
  for (const db of [plain, kept]) row(db, "late", 200, "2026-10-01T10:30:00.000Z", 50, 1);
  expect(answers(kept)).toBe(answers(plain));
  expect(answers(plain)).not.toBe(want);
  // a conversation that started without a project gets one later (record.ts coalesces it in): its kept rows follow
  const before = answers(plain);
  for (const db of [plain, kept]) db.prepare("update conversations set project = 'beta' where id = 'cv_prev' and project is null").run();
  expect(answers(plain)).not.toBe(before);
  expect(answers(kept)).toBe(answers(plain));
}, 20_000);

test("kept hours: the no-project set leaves out cv_side, cv_commons and cv_dashboard, and shrinks when the hour holding a conversation's rows is dropped", () => {
  const db = openDb(":memory:");
  db.prepare("insert into engine_runs(id, kind, command, started_at, version, git_sha, config_hash, price_json) values ('run_a', 'serve', null, '2026-09-01T00:00:00Z', '1.0', null, '', '{}')").run();
  const add = (id: string, conv: string, at: string) => {
    db.prepare("insert or ignore into conversations(id, conversation_key, client, project, first_at, last_at) values (?, ?, 'other', null, ?, ?)").run(conv, conv, at, at);
    db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, duration_ms)
      values (?, ?, 1, ?, 'messages', 'client', 'm', 'm', 'p', 0, 1)`).run(id, conv, at);
    db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values (?, 'run_a', 1, 'anthropic')").run(id);
  };
  for (const conv of ["cv_x", "cv_side", "cv_commons", "cv_dashboard"]) add(`${conv}_1`, conv, "2026-10-01T10:00:00.000Z");
  add("cv_y_1", "cv_y", "2026-10-01T11:00:00.000Z");
  q.keepHours(db);
  const asked: string[][] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const st = prepare(sql);
    if (sql.includes("project is not null and id in")) {
      const all = st.all.bind(st);
      st.all = ((json: string) => (asked.push(JSON.parse(json).sort()), all(json))) as typeof st.all;
    }
    return st;
  }) as typeof db.prepare;
  const both = { fromIso: "2026-10-01T10:00:00.000Z", toIso: "2026-10-01T12:00:00.000Z" };
  vi.useFakeTimers({ now: Date.parse("2026-10-05T00:00:00Z"), toFake: ["Date"] });
  try {
    q.windowRows(db, both);
    q.windowRows(db, both);
    expect(asked).toEqual([["cv_x", "cv_y"]]); // the fixed ids never get a project: never asked about
    vi.setSystemTime(Date.parse("2026-10-05T00:11:00Z")); // both hours idle for 11 minutes: dropped; only 11:00 is read again
    q.windowRows(db, { fromIso: "2026-10-01T11:00:00.000Z", toIso: "2026-10-01T12:00:00.000Z" });
    q.windowRows(db, both);
    expect(asked).toEqual([["cv_x", "cv_y"], ["cv_y"]]);
  } finally {
    vi.useRealTimers();
  }
});

test("metrics: context_status_split groups include budget", () => {
  expect(m(build(), "context_status_split").groups).toHaveProperty("budget", 0);
});
