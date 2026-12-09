import { test, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.ts";
import { spentToday } from "../src/dashboard/spend.ts";
import type { ReflectDeps } from "../src/memory/reflect.ts";
import { correctMemory, saveMemory, writeDecision, type Judge } from "../src/memory/save.ts";
import { actionRequest } from "../ui/pages/memory.js";
import { MemoryStore, type MemoryInput } from "../src/memory/store.ts";
import { claim, type WorkerDeps } from "../src/memory/worker.ts";
import { startCommons } from "./helpers/mock-upstream.ts";
import { rebuildRequests, type FixtureLine } from "./helpers/replay.ts";
import { capture } from "./helpers/plans.ts";

type Obj = Record<string, any>;

const fixture: FixtureLine[] = readFileSync("fixtures/claude-code-loop.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
const TODAY = "2026-10-22";
const REFLECTED = '{"memories":[{"kind":"fact","title":"Deploy tool","content":"deploys go through rsync"}]}';

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

/** Reflection deps with a canned reply and judge: no model is called for reflection (the dashboard's own judge and compare go to the mock). */
function workerFor(db: DatabaseSync, reply: () => string, judge: Judge = async () => null): WorkerDeps {
  const memories = new MemoryStore(db, (t) => t);
  const reflect: ReflectDeps = {
    db, model: "claude-haiku-4-5", maxMemories: 5, today: () => TODAY, now: () => new Date().toISOString(), mask: (t) => t, failuresDir: mkdtempSync(join(tmpdir(), "commons-fail-")), log: () => {}, withheldTools: [],
    ask: async () => ({ text: reply(), usage: { input: 10, output: 5, cache_read: null, cache_write: null }, model: "claude-haiku-4-5", ms: 1, costUsd: null, servedProvider: "anthropic" }),
    saveDeps: (_, runId) => ({ store: memories, embedOf: null, judge, today: () => TODAY, log: () => {}, source: "reflection", reflectionRunId: runId, onDecision: (d) => writeDecision(db, "run_test", d) }),
  };
  return { reflect, save: { embedOf: null, judge, today: () => TODAY, log: () => {} }, quietMinutes: 15, log: () => {} };
}

/** Commons with the dashboard and a session; `post` sends JSON from the dashboard's origin, `get` reads. */
async function start(opts: { memory?: MemoryInput[]; reply?: () => string; judge?: Judge } = {}) {
  const db = openDb(":memory:");
  // every call answered 200 (the fixture's 529 lines would fail whichever action's call lands on them)
  const c = await startCommons(fixture.map((l) => ({ ...l, response: { ...l.response, status: 200 } })), {
    db, uiDir: mkdtempSync(join(tmpdir(), "commons-ui-")), memory: { enabled: true, seed: opts.memory ?? [] }, worker: workerFor(db, opts.reply ?? (() => REFLECTED), opts.judge),
  });
  open.push(c);
  const raw = (method: string, path: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; headers: Obj; text: string }>((ok, fail) => {
      const req = request({ host: "127.0.0.1", port: c.port, method, path, headers: { host: `127.0.0.1:${c.port}`, ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString() }));
      });
      req.on("error", fail);
      req.end(body);
    });
  const login = await raw("GET", `/_commons/?t=${c.dashboard!.oneTimeToken()}`, {});
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  const parsed = (r: { status: number; headers: Obj; text: string }) => ({ status: r.status, body: r.headers["content-type"] === "application/json" ? JSON.parse(r.text) : r.text });
  const post = async (path: string, body: unknown = {}) =>
    parsed(await raw("POST", `/_commons/api/v1${path}`, { cookie, origin: `http://127.0.0.1:${c.port}`, "content-type": "application/json" }, JSON.stringify(body)));
  const get = async (path: string) => parsed(await raw("GET", `/_commons/api/v1${path}`, { cookie }));
  /** Posts the first `n` fixture lines through the gateway, as the claude-code client. */
  const replay = async (n: number) => {
    const bodies = rebuildRequests(fixture);
    for (let i = 0; i < n; i++)
      await (await fetch(c.base + fixture[i]!.endpoint, { method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" }, body: JSON.stringify(bodies[i]) })).text();
    return c.db.prepare("select id, seq, conversation_id from requests where origin = 'client' order by seq").all() as Obj[];
  };
  const audit = (id: string) =>
    (c.db.prepare("select a.action, a.reason, am.source from memory_audit a left join memory_audit_meta am on am.audit_id = a.id where a.memory_id = ? order by a.at, a.rowid").all(id) as Obj[]).map((r) => ({ ...r }));
  return { ...c, post, get, replay, audit };
}

test("POST memories, move, delete, restore leave the same audit rows as the CLI plus meta source dashboard and a save decision (Review Focus 5)", async () => {
  const c = await start();
  const created = await c.post("/memories", { kind: "fact", title: "Deploy target", content: "rsync to deploy@host", project: "alpha" });
  expect(created.status).toBe(200);
  expect(created.body).toMatchObject({ outcome: "created", judge: "not_asked" });
  const id = created.body.memoryId as string;
  expect((await c.post(`/memories/${id}/move`, { project: "beta" })).body).toMatchObject({ id, project: "beta" });
  expect((await c.post(`/memories/${id}/move`, { global: true })).body).toMatchObject({ id, project: null });
  expect((await c.post(`/memories/${id}/delete`)).body).toEqual({ deleted: [id] });
  expect((await c.post(`/memories/${id}/restore`)).body).toMatchObject({ undeleted: [expect.objectContaining({ id })] });
  expect((await c.post(`/memories/${id}/restore`)).status).toBe(409); // a live row is neither superseded nor deleted: the store's refusal
  expect((await c.post("/memories/mem_none/delete")).status).toBe(404);
  expect((await c.post("/memories", { kind: "fact", title: "t", content: "c", project: "_unassigned" })).status).toBe(400);
  expect((await c.post("/memories", { kind: "fact", title: "t", content: "c" })).status).toBe(400); // project or global, exactly one

  // the CLI's calls on a second database: the same store functions, source cli
  const db = openDb(":memory:");
  const store = new MemoryStore(db, (t) => t);
  const d = await saveMemory({ store, embedOf: null, judge: async () => null, today: () => TODAY, log: () => {}, source: "cli", onDecision: (x) => writeDecision(db, "run_cli", x) }, { kind: "fact", title: "Deploy target", content: "rsync to deploy@host", project: "alpha" });
  store.move(d.memoryId, "beta", "cli");
  store.move(d.memoryId, null, "cli");
  store.remove(d.memoryId, "cli", "cli");
  store.undelete(d.memoryId, "cli");
  const cli = (db.prepare("select a.action, a.reason, am.source from memory_audit a join memory_audit_meta am on am.audit_id = a.id order by a.at, a.rowid").all() as Obj[]).map((r) => ({ ...r }));
  const mine = c.audit(id);
  // same actions and reasons (a delete's reason names who deleted), source dashboard instead of cli
  expect(mine).toEqual(cli.map((r) => ({ ...r, reason: r.reason === "cli" ? "dashboard" : r.reason, source: "dashboard" })));
  expect(c.db.prepare("select source, outcome, memory_id from save_decisions").all()).toEqual([{ source: "dashboard", outcome: "created", memory_id: id }]);
});

test("POST memories/:id/correct on a superseded row → 409 naming the live memory (review point 2); with a future valid_from → scheduled", async () => {
  const c = await start();
  const m = c.memories.insert({ kind: "fact", title: "Editor", content: "uses vim", project: "alpha" }, null);
  const fixed = await c.post(`/memories/${m.id}/correct`, { content: "uses helix" });
  expect(fixed.status).toBe(200);
  expect(fixed.body).toMatchObject({ live: { id: m.id, content: "uses helix" }, superseded: { content: "uses vim", superseded_by: m.id } });
  const old = fixed.body.superseded.id as string;
  const refused = await c.post(`/memories/${old}/correct`, { content: "uses emacs" });
  expect(refused.status).toBe(409);
  expect(refused.body.error).toContain(m.id);
  const later = await c.post(`/memories/${m.id}/correct`, { content: "uses zed", valid_from: "2099-01-01" });
  expect(later.body).toMatchObject({ scheduled: { state: "scheduled", content: "uses zed", superseded_by: m.id, valid_from: "2099-01-01" } });
  expect(c.audit(m.id).map((r) => r.source)).toEqual([null, "correction"]); // this test's insert (no source), then the supersede; the scheduled row has its own
  expect(c.db.prepare("select source, outcome from save_decisions order by at, rowid").all()).toEqual([{ source: "correction", outcome: "superseded" }, { source: "correction", outcome: "scheduled" }]);
  expect((await c.post("/memories/mem_none/correct", { content: "x" })).status).toBe(404);
});

test("reflection/run while the worker holds the claim → 409; dry-run saves nothing and returns parsed items", async () => {
  const c = await start();
  c.db.exec(`insert into conversations(id, conversation_key, client, project, first_at, last_at) values ('cv_r', 'k', 'claude_code', 'alpha', '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z');
    insert into turns(id, conversation_id, idx, started_seq, ended_seq, prompt_text, status) values ('tn1', 'cv_r', 1, 1, 1, 'I deploy with rsync', 'completed'), ('tn2', 'cv_r', 2, 2, 2, 'and test first', 'completed');`);
  const dry = await c.post("/reflection/dry-run", { conversation_id: "cv_r", from_turn: 2, to_turn: 2 });
  expect(dry.status).toBe(200);
  expect(dry.body).toEqual({ conversation_id: "cv_r", from_turn: 2, to_turn: 2, turns: 1, parse_ok: true, items: [{ kind: "fact", title: "Deploy tool", content: "deploys go through rsync" }], invalid: [] });
  expect(c.db.prepare("select (select count(*) from memories) + (select count(*) from reflection_runs) + (select count(*) from save_decisions) as n").get()).toEqual({ n: 0 });
  expect((await c.post("/reflection/dry-run", { conversation_id: "cv_none" })).status).toBe(404);

  expect(claim(c.db, "cv_r", new Date().toISOString())).toBe(true); // the worker's claim
  const busy = await c.post("/reflection/run", { conversation_id: "cv_r" });
  expect(busy.status).toBe(409);
  expect(busy.body.error).toMatch(/being reflected/);
  c.db.prepare("update conversations set reflecting_since = null").run();
  const ran = await c.post("/reflection/run", { conversation_id: "cv_r" });
  expect(ran.status).toBe(200);
  expect(ran.body.run).toMatchObject({ conversation_id: "cv_r", from_turn: 1, to_turn: 2, saved: 1, failure: null });
  expect(ran.body.maintenance).toEqual({ promoted: 0, savedFromSchedule: 0, expired: 0, failed: 0, embedded: 0 });
  expect((await c.post("/reflection/run", { conversation_id: "cv_none" })).status).toBe(404);
});

test("two dashboard writes to one memory: the second sees the first's result (no lost update)", async () => {
  const c = await start();
  const m = c.memories.insert({ kind: "preference", title: "Tabs", content: "two spaces", project: null }, null);
  const [a, b] = await Promise.all([c.post(`/memories/${m.id}/correct`, { content: "four spaces" }), c.post(`/memories/${m.id}/correct`, { content: "tabs" })]);
  expect([a.status, b.status]).toEqual([200, 200]);
  // both corrections are in the chain: the second superseded the first's value, not the original's
  const chain = c.db.prepare("select content, state from memories where id = ? or superseded_by = ? order by created_at, rowid").all(m.id, m.id) as Obj[];
  expect(chain.map((r) => r.content).sort()).toEqual(["four spaces", "tabs", "two spaces"].sort());
  expect(chain.filter((r) => r.state === "active")).toHaveLength(1);
  const [first, second] = a.body.superseded.content === "two spaces" ? [a, b] : [b, a];
  expect(second.body.superseded.content).toBe(first.body.live.content);
});

test("compare with an OpenAI body to an anthropic-kind model → commons.format_mismatch shown, no row", async () => {
  const c = await start();
  const body = { model: "gpt-5-codex", messages: [{ role: "user", content: "hello" }] };
  await (await fetch(`${c.base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).text();
  const { id } = c.db.prepare("select id from requests where endpoint = 'chat_completions'").get() as Obj;
  const rows = () => (c.db.prepare("select count(*) as n from requests").get() as Obj).n;
  const before = rows();
  c.config.dashboard.daily_spend_cap_usd = 0; // the format rule is reported first, even when the cap would refuse too
  const r = await c.post("/compare", { request_id: id, models: ["claude-sonnet-4-5"], body: "client" });
  c.config.dashboard.daily_spend_cap_usd = 1;
  expect(r.status).toBe(409);
  expect(r.body.error).toMatch(/^commons\.format_mismatch: /);
  expect(rows()).toBe(before);
  // a matching model runs: one row per model in the request's conversation, purpose dashboard.compare, the group stored on the annotation
  const ann = await c.post("/annotations", { target_kind: "request", target_id: id, label: "wrong_model", note: "try another" });
  expect(ann.status).toBe(200);
  const ok = await c.post("/compare", { request_id: id, models: ["gpt-5-codex", "gpt-5-codex"], body: "forwarded", annotation_id: ann.body.id });
  expect(ok.status).toBe(200);
  expect(ok.body.lines).toHaveLength(1);
  expect(c.db.prepare("select purpose, conversation_id from requests where compare_group = ?").all(ok.body.group)).toEqual([{ purpose: "dashboard.compare", conversation_id: expect.any(String) }]);
  expect((c.db.prepare("select compare_group from annotations where id = ?").get(ann.body.id) as Obj).compare_group).toBe(ok.body.group);
  expect((await c.post("/annotations", { target_kind: "request", target_id: "rq_none", label: "slow" })).status).toBe(404);
  expect((await c.post(`/annotations/${ann.body.id}/resolve`, { status: "resolved", resolution: "switched models" })).body).toMatchObject({ status: "resolved", resolution: "switched models", resolved_at: expect.any(String) });
});

test("benchmark/review: estimate lists one part per candidate, no model is 400, the cap refuses before any call, then one own call per candidate in cv_dashboard", async () => {
  const c = await start();
  await c.replay(1);
  const conv = (c.db.prepare("select conversation_id as id from requests where origin = 'client' limit 1").get() as Obj).id;
  const run = (c.db.prepare("select id from engine_runs limit 1").get() as Obj).id;
  c.db.prepare("insert into events(id, at, run_id, kind, code, owner, conversation_id) values ('ev_t', ?, ?, 'fallback', 'fallback.rate_limit', 'provider', ?)").run(new Date().toISOString(), run, conv);
  const calls = () => (c.db.prepare("select count(*) as n from requests where purpose = 'benchmark.review'").get() as Obj).n;
  expect(c.config.measure.review_model).toBeNull();
  expect((await c.post("/benchmark/review", {})).status).toBe(400); // no model given, none configured
  expect((await c.post("/benchmark/review", { model: "nope" })).status).toBe(400);
  const est = await c.get(`/estimate?action=benchmark_review&body=${encodeURIComponent(JSON.stringify({ model: "claude-sonnet-4-5" }))}`);
  expect(est.status).toBe(200);
  expect(est.body.parts).toHaveLength(1);
  expect(est.body.total_usd).toBeGreaterThan(0);
  c.config.dashboard.daily_spend_cap_usd = 0;
  expect((await c.post("/benchmark/review", { model: "claude-sonnet-4-5" })).status).toBe(409);
  expect(calls()).toBe(0);
  c.config.dashboard.daily_spend_cap_usd = 1;
  const ok = await c.post("/benchmark/review", { model: "claude-sonnet-4-5" });
  expect(ok.status).toBe(200);
  expect(ok.body).toMatchObject({ model: "claude-sonnet-4-5", candidates: 1 });
  expect(ok.body.reviewed + ok.body.failed).toBe(1);
  expect(calls()).toBe(1);
});

test("benchmark mark: one open annotation per request, the note kept, adding twice does not duplicate, remove sets wont_fix, the conversation shows it", async () => {
  const c = await start();
  const body = { model: "gpt-5-codex", messages: [{ role: "user", content: "hello" }] };
  await (await fetch(`${c.base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).text();
  const { id, conversation_id } = c.db.prepare("select id, conversation_id from requests where endpoint = 'chat_completions'").get() as Obj;
  const marks = () => c.db.prepare("select id, status, note from annotations where target_id = ? and label = 'benchmark' order by created_at, id").all(id) as Obj[];
  const first = await c.post("/annotations", { target_kind: "request", target_id: id, label: "benchmark", note: "short question" });
  expect(first.status).toBe(200);
  expect(marks()).toEqual([{ id: first.body.id, status: "open", note: "short question" }]);
  const again = await c.post("/annotations", { target_kind: "request", target_id: id, label: "benchmark", note: "second try" });
  expect(again.body.id).toBe(first.body.id);
  expect(marks()).toHaveLength(1);
  const detail = (await c.get(`/conversations/${conversation_id}?limit=200`)).body;
  const reqs = [...detail.turns.flatMap((t: Obj) => t.requests), ...detail.unturned] as Obj[];
  expect(reqs.find((r) => r.id === id)?.benchmark).toBe(first.body.id);
  expect(reqs.filter((r) => r.id !== id).every((r) => r.benchmark === null)).toBe(true);
  // a mark is not a problem flag: out of the Inbox, the flag counts and eval's open cases; the Annotations list filters it by label
  expect(((await c.get("/inbox")).body.open_annotations as Obj[]).map((a) => a.label)).not.toContain("benchmark");
  expect((await c.get("/conversations?has_flag=1")).body.items).toEqual([]);
  expect((await c.get("/annotations?label=benchmark")).body.items.map((a: Obj) => a.id)).toEqual([first.body.id]);
  expect((await c.post(`/annotations/${first.body.id}/resolve`, { status: "wont_fix" })).body).toMatchObject({ status: "wont_fix" });
  const after = (await c.get(`/conversations/${conversation_id}?limit=200`)).body;
  expect([...after.turns.flatMap((t: Obj) => t.requests), ...after.unturned].find((r: Obj) => r.id === id).benchmark).toBeNull();
  const readded = await c.post("/annotations", { target_kind: "request", target_id: id, label: "benchmark" });
  expect(readded.body.id).not.toBe(first.body.id); // a removed mark does not come back by itself: a new open one
  expect(marks().map((m) => m.status)).toEqual(["wont_fix", "open"]);
});

test("spend cap refuses an action over the cap before any call", async () => {
  const c = await start();
  const [, turnA] = await c.replay(2);
  const calls = c.mock.calls.length;
  c.config.dashboard.daily_spend_cap_usd = 0.000001;
  const r = await c.post("/compare", { request_id: turnA.id, models: ["claude-sonnet-4-5"], body: "client" });
  expect(r.status).toBe(409);
  expect(r.body.error).toMatch(/daily_spend_cap_usd/);
  expect(c.mock.calls.length).toBe(calls);
  // a model with no price has no estimate: refused, never counted as $0
  c.config.dashboard.daily_spend_cap_usd = 1;
  c.config.models.push({ name: "mystery-1", provider: "anthropic", tier: "deep" });
  const unpriced = await c.post("/compare", { request_id: turnA.id, models: ["mystery-1"], body: "client" });
  expect(unpriced.status).toBe(409);
  expect(unpriced.body.error).toMatch(/no price for mystery-1/);
  expect(c.mock.calls.length).toBe(calls);
  // within the cap: the call runs and what it cost counts toward today
  expect((await c.post("/compare", { request_id: turnA.id, models: ["claude-haiku-4-5"], body: "client" })).status).toBe(200);
  expect(spentToday(c.db, "UTC")).toBeGreaterThan(0);
});

test("GET memories/preview runs the request path's search on typed text; GET requests/:id/forwarded is the rebuilt body", async () => {
  const c = await start({ memory: [{ kind: "fact", title: "Deploy target", content: "rsync deploys the build", project: "sync-tools" }] });
  const preview = await c.get("/memories/preview?q=rsync%20deploys&project=sync-tools");
  expect(preview.status).toBe(200);
  expect(preview.body.items.map((h: Obj) => [h.title, h.injected])).toEqual([["Deploy target", true]]);
  expect(preview.body.items[0]).not.toHaveProperty("embedding");
  expect((await c.get("/memories/preview")).status).toBe(400);
  const [, turnA] = await c.replay(2);
  const forwarded = await c.get(`/requests/${turnA.id}/forwarded`);
  expect(JSON.stringify(forwarded.body)).toBe(c.mock.calls[1]!.raw);
  expect((await c.get("/requests/rq_none/forwarded")).status).toBe(404);
});

test("memory_baseline: two calls with identical parameters, one body with the memory block and one without; A/B order random; arm hidden until POST eval/results; verdict maps to passed 1/0/null; both calls counted by the spend cap", async () => {
  const c = await start({ memory: [{ kind: "preference", title: "Shell style", content: "bash scripts use set -euo pipefail", project: null }] });
  const [, turnA] = await c.replay(2);
  const ann = await c.post("/annotations", { target_kind: "request", target_id: turnA.id, label: "memory_baseline" });
  expect(ann.status).toBe(200);
  const before = c.mock.calls.length;
  const run = await c.post("/eval", { annotation_ids: [ann.body.id] });
  expect(run.status).toBe(200);
  expect(run.body).toEqual({ evalRunId: expect.stringMatching(/^ev_/), cases: 1, passed: 0 });

  // two calls on the served model; the same parameters, the bodies differ only by the block
  const arms = c.mock.calls.slice(before).map((x: Obj) => x.body);
  expect(arms).toHaveLength(2);
  const strip = (b: Obj) => JSON.stringify(b).replace(/\n\n<commons_memory[^]*?<\/commons_memory>/g, "").replace(/,\{"type":"text","text":"<commons_memory[^]*?<\/commons_memory>"\}/g, "");
  expect(arms.filter((b) => JSON.stringify(b).includes("<commons_memory"))).toHaveLength(1);
  expect(strip(arms[0]!)).toBe(strip(arms[1]!));
  expect(arms.every((b) => b.model === "claude-sonnet-4-5" && !("stream" in b))).toBe(true);
  const rows = c.db.prepare("select purpose, conversation_id from requests where purpose like 'dashboard.%' order by seq").all() as Obj[];
  expect(rows).toEqual([{ purpose: "dashboard.eval", conversation_id: turnA.conversation_id }, { purpose: "dashboard.eval", conversation_id: turnA.conversation_id }]);
  expect(spentToday(c.db, "UTC")).toBeGreaterThan(0);

  // the arm stays hidden: A and B answers only, no order, no per-arm usage
  const stored = JSON.parse((c.db.prepare("select detail_json from eval_results").get() as Obj).detail_json);
  expect(stored).toMatchObject({ label: "memory_baseline", order: expect.any(Array), with_memory: { usage_input: expect.any(Number) }, without_memory: { usage_input: expect.any(Number) }, memory_ids: [expect.any(String)] });
  expect([...stored.order].sort()).toEqual(["with", "without"]);
  const hidden = (await c.get(`/eval/runs/${run.body.evalRunId}`)).body.results[0];
  expect(hidden.passed).toBeNull();
  expect(Object.keys(hidden.detail).sort()).toEqual(["a", "b", "label", "model"]);
  expect(JSON.stringify(hidden)).not.toMatch(/with_memory|without_memory|order|memory_ids/);

  // no other GET tells the arms apart before the verdict: no block, no per-arm usage, cost or duration (review round 1)
  const armIds = (c.db.prepare("select id from requests where purpose = 'dashboard.eval' order by seq").all() as Obj[]).map((r) => r.id as string);
  expect([...armIds].sort()).toEqual([stored.with_memory.request_id, stored.without_memory.request_id].sort());
  const leaks = async () => {
    const out: string[] = [];
    const conv = (await c.get(`/conversations/${turnA.conversation_id}`)).body;
    const armRows = [...conv.unturned, ...conv.turns.flatMap((t: Obj) => t.requests)].filter((r: Obj) => armIds.includes(r.id));
    if (armRows.length !== 2 || armRows.some((r: Obj) => r.usage_input !== null || r.cost !== null || r.duration_ms !== null || !r.hidden)) out.push("conversation usage");
    for (const id of armIds) {
      const detail = await c.get(`/requests/${id}`);
      const full = await c.get(`/requests/${id}?full=1`);
      const forwarded = await c.get(`/requests/${id}/forwarded`);
      if ([detail.body, full.body, forwarded.body].some((b) => JSON.stringify(b).includes("commons_memory"))) out.push(`${id}: block`);
      if (detail.body.request.usage_input !== null || detail.body.request.duration_ms !== null || detail.body.request.cost !== null) out.push(`${id}: usage`);
      if (forwarded.status === 200) out.push(`${id}: forwarded`);
    }
    if (JSON.stringify((await c.get("/cost?group=purpose&range=1d")).body.unknown).includes("usage")) out.push("cost");
    return out;
  };
  expect(await leaks()).toEqual([]);
  expect((await c.get(`/requests/${armIds[0]}`)).body.request.hidden).toMatch(/memory_baseline arm/);

  // "A better": passed 1 when A was the with-memory arm, else 0; then everything shows
  expect((await c.post(`/eval/results/${run.body.evalRunId}/${ann.body.id}`, { passed: 1 })).status).toBe(400); // a baseline verdict is a, b or same
  const judged = await c.post(`/eval/results/${run.body.evalRunId}/${ann.body.id}`, { verdict: "a", note: "A is more specific" });
  expect(judged.status).toBe(200);
  const expected = stored.order[0] === "with" ? 1 : 0;
  expect(judged.body).toMatchObject({ passed: expected, detail: { verdict: "a", note: "A is more specific", order: stored.order } });
  expect((await c.get(`/eval/runs/${run.body.evalRunId}`)).body.results[0].detail).toHaveProperty("with_memory");
  const withArm = await c.get(`/requests/${stored.with_memory.request_id}`);
  expect(withArm.body.request.usage_input).toBe(stored.with_memory.usage_input);
  expect(withArm.body.request_body.text).toContain("commons_memory");
  expect(JSON.stringify((await c.get(`/requests/${stored.with_memory.request_id}?full=1`)).body)).toContain("commons_memory");
  expect(c.db.prepare("select passed from eval_runs").get()).toEqual({ passed: expected });
  const same = await c.post(`/eval/results/${run.body.evalRunId}/${ann.body.id}`, { verdict: "same" });
  expect(same.body.passed).toBeNull();
  expect(c.db.prepare("select passed from eval_runs").get()).toEqual({ passed: 0 });
});

test("memory_baseline on a later turn: memory_ids lists an earlier turn's re-inserted block; each arm's request_id is the row its own call wrote", async () => {
  const c = await start({ memory: [{ kind: "preference", title: "Shell style", content: "bash scripts use set -euo pipefail", project: null }] });
  const rows = await c.replay(9);
  const starts = c.db.prepare("select r.id, r.at from turns t join requests r on r.conversation_id = t.conversation_id and r.seq = t.started_seq order by t.idx").all() as Obj[];
  const later = starts[starts.length - 1]!;
  expect(starts.length).toBeGreaterThan(1);
  // the blocks of earlier turns stored before the later turn arrived, re-inserted into its body
  const earlier = (c.db.prepare("select item_ids from context_blocks where conversation_id = ? and created_at < ? and block != ''").all(rows[0]!.conversation_id, later.at) as Obj[])
    .flatMap((b) => JSON.parse(b.item_ids) as string[]);
  expect(earlier.length).toBeGreaterThan(0);
  const ann = await c.post("/annotations", { target_kind: "request", target_id: later.id, label: "memory_baseline" });
  expect((await c.post("/eval", { annotation_ids: [ann.body.id] })).status).toBe(200);
  const stored = JSON.parse((c.db.prepare("select detail_json from eval_results").get() as Obj).detail_json);
  expect(stored.memory_ids).toEqual(expect.arrayContaining(earlier));
  const arms = c.db.prepare("select id from requests where purpose = 'dashboard.eval' order by seq").all() as Obj[];
  expect([stored.with_memory.request_id, stored.without_memory.request_id].sort()).toEqual(arms.map((r) => r.id).sort());
}, 30_000);

test("the Memory page's actions, sent as the page builds them (actionRequest), leave the CLI's audit rows with source and a save decision (Review Focus 5, Task 19)", async () => {
  const c = await start();
  const send = async (action: string, id: string | null, input: Obj) => {
    const { path, body } = actionRequest(action, id, input);
    const r = await c.post(`/${path}`, body);
    expect(r.status, `${action}: ${JSON.stringify(r.body)}`).toBe(200);
    return r.body;
  };
  const id = (await send("add", null, { kind: "fact", title: "Editor", content: "uses vim", project: "personal", valid_from: "" })).memoryId as string;
  const old = (await send("correct", id, { content: "uses helix", title: "", valid_from: "" })).superseded.id as string;
  await send("restore", old, {});
  await send("move", id, { global: true }); // D3: promote a chat memory to global
  expect((await send("delete", id, {})).deleted.sort()).toEqual([id, old].sort());
  expect((await c.get(`/memories/${id}`)).body).toMatchObject({ memory: null, deleted: true });
  await send("undelete", id, {});
  await send("flag", id, { label: "memory_wrong", note: "stale" });

  // the CLI's path on a second database: the same store functions (correctMemory for correct, which the CLI has no command for)
  const db = openDb(":memory:");
  const store = new MemoryStore(db, (t) => t);
  const deps = (source: "cli" | "correction") => ({ store, embedOf: null, judge: async () => null, today: () => TODAY, log: () => {}, source, onDecision: (x: any) => writeDecision(db, "run_cli", x) });
  const d = await saveMemory(deps("cli"), { kind: "fact", title: "Editor", content: "uses vim", project: "personal" });
  const out = await correctMemory(deps("correction"), d.memoryId, { content: "uses helix" });
  store.restore((out as { superseded: { id: string } }).superseded.id, "cli");
  store.move(d.memoryId, null, "cli");
  store.remove(d.memoryId, "cli", "cli");
  store.undelete(d.memoryId, "cli");

  /**
   * Audit rows with the whole row before and after, each memory id (the row's, `id`, `superseded_by`) replaced by its order of first appearance
   * (ids differ between the two databases); timestamps, `recorded_by` and `valid_from` (today on each side) dropped.
   */
  const rows = (x: DatabaseSync) => {
    const seen: string[] = [];
    const n = (id: string) => (seen.includes(id) ? seen : (seen.push(id), seen)).indexOf(id);
    const row = (json: string | null) => {
      if (json === null) return null;
      const { created_at: _c, updated_at: _u, last_reviewed_at: _l, recorded_by: _r, valid_from: _v, ...o } = JSON.parse(json) as Obj;
      return { ...o, id: n(o.id), superseded_by: o.superseded_by === null ? null : n(o.superseded_by) };
    };
    return (x.prepare("select a.memory_id, a.action, a.reason, am.source, a.before_json, a.after_json from memory_audit a left join memory_audit_meta am on am.audit_id = a.id order by a.at, a.rowid").all() as Obj[])
      .map(({ memory_id, before_json, after_json, ...r }) => ({ memory: n(memory_id), ...r, before: row(before_json), after: row(after_json) }) as Obj);
  };
  const cli = rows(db);
  expect(cli.map((r) => r.action)).toEqual(["insert", "superseded", "supersede", "restore", "restore", "move", "move", "remove", "remove", "restore", "restore"]);
  expect(cli.filter((r) => r.action === "move").map((r) => r.after.project)).toEqual([null, null]); // the chain moved to global
  expect(rows(c.db)).toEqual(cli.map((r) => ({ ...r, reason: r.reason === "cli" ? "dashboard" : r.reason, source: r.source === "cli" ? "dashboard" : r.source })));
  const decisions = (x: DatabaseSync) => x.prepare("select source, outcome from save_decisions order by at, rowid").all();
  expect(decisions(c.db)).toEqual([{ source: "dashboard", outcome: "created" }, { source: "correction", outcome: "superseded" }]);
  expect(decisions(db)).toEqual([{ source: "cli", outcome: "created" }, { source: "correction", outcome: "superseded" }]);
  expect(c.db.prepare("select target_kind, target_id, label, note, status from annotations").all()).toEqual([{ target_kind: "memory", target_id: id, label: "memory_wrong", note: "stale", status: "open" }]);
});

test("GET estimate: the calls each POST charges with tokens and dollars, the total, today's spend, the cap and the POST's own refusal (D5, §10.7)", async () => {
  const c = await start();
  const [, turnA] = await c.replay(2);
  const est = (action: string, body: unknown) => c.get(`/estimate?action=${action}&body=${encodeURIComponent(JSON.stringify(body))}`);
  c.config.memory.embedding = { provider: "anthropic", model: "embed-x" } as never; // an unpriced embedding: counted at the $0.001 bound
  const before = c.db.prepare("select (select count(*) from requests) + (select count(*) from memories) + (select count(*) from save_decisions) as n").get();

  const add = { kind: "fact", title: "Deploy", content: "rsync to deploy@host", project: "alpha" };
  const a = await est("add", add);
  expect(a.status).toBe(200);
  expect(a.body.parts.map((p: Obj) => p.call)).toEqual(["judge", "judge", "judge", "embedding"]);
  expect(a.body.parts[0]).toMatchObject({ model: "claude-haiku-4-5", input_tokens: 1334, output_tokens: 1024 });
  expect(a.body.parts[3]).toEqual({ call: "embedding", model: "embed-x", input_tokens: 9, output_tokens: 0, usd: 0.001 });
  expect(a.body.total_usd).toBeCloseTo(a.body.parts.reduce((t: number, p: Obj) => t + p.usd, 0), 12);
  expect(a.body).toMatchObject({ action: "add", spent_today: 0, cap: 1, refusal: null });
  expect((await est("correct", { content: "uses helix" })).body.parts).toEqual([{ call: "embedding", model: "embed-x", input_tokens: 70, output_tokens: 0, usd: 0.001 }]); // a blank title counts 200 characters
  expect((await est("preview", { q: "x".repeat(3000), project: "alpha" })).body.parts).toEqual([{ call: "embedding", model: "embed-x", input_tokens: 667, output_tokens: 0, usd: 0.001 }]);

  // over the cap: the estimate says it will be refused, in the POST's words, and the POST then refuses with exactly them
  c.config.dashboard.daily_spend_cap_usd = 0.000001;
  const over = await est("add", add);
  expect(over.body.refusal).toMatch(/daily_spend_cap_usd: \$0\.0000 spent today of \$0\.000001; this action needs about \$/);
  const posted = await c.post("/memories", add);
  expect(posted).toEqual({ status: 409, body: { error: over.body.refusal } });
  const compare = { request_id: turnA.id, models: ["claude-haiku-4-5"], body: "client" };
  const ce = await est("compare", compare);
  expect(ce.body.parts).toHaveLength(1);
  expect(ce.body.parts[0]).toMatchObject({ call: "completion", model: "claude-haiku-4-5" });
  expect((await c.post("/compare", compare)).body.error).toBe(ce.body.refusal);

  // an unpriced completion: no total (never $0), refused before any call
  c.config.dashboard.daily_spend_cap_usd = 1;
  c.config.models.push({ name: "mystery-1", provider: "anthropic", tier: "deep" });
  const u = await est("compare", { ...compare, models: ["mystery-1"] });
  expect(u.body.parts[0]).toMatchObject({ model: "mystery-1", usd: null });
  expect(u.body.total_usd).toBeNull();
  expect(u.body.refusal).toMatch(/no price for mystery-1/);

  // the POST's validation and refusals: 400 for a bad body or action, 404 for a missing row, 409 with memory disabled (no worker)
  expect((await est("add", { kind: "fact" })).status).toBe(400);
  expect((await c.get("/estimate?action=nope")).status).toBe(400);
  expect((await c.get("/estimate?action=add&body=%7B")).status).toBe(400);
  expect((await est("compare", { ...compare, request_id: "rq_none" })).status).toBe(404);
  // GET writes nothing
  expect(c.db.prepare("select (select count(*) from requests) + (select count(*) from memories) + (select count(*) from save_decisions) as n").get()).toEqual(before);
});

test("GET estimate for compare, eval, run and dry-run reads no body column on the main thread: sizes and max_tokens come from SQL, transcripts at their longest (stage 5 carry, review round 1)", async () => {
  const c = await start({ memory: [{ kind: "preference", title: "Shell style", content: "bash scripts use set -euo pipefail", project: null }] });
  const [, turnA] = await c.replay(2);
  const est = (action: string, body: unknown) => c.get(`/estimate?action=${action}&body=${encodeURIComponent(JSON.stringify(body))}`);
  const baseline = await c.post("/annotations", { target_kind: "request", target_id: turnA.id, label: "memory_baseline" });
  const slow = await c.post("/annotations", { target_kind: "request", target_id: turnA.id, label: "slow" });
  const answers: Obj[] = [];
  const sqls = await capture(c.db, async () => {
    for (const body of ["client", "forwarded"]) answers.push((await est("compare", { request_id: turnA.id, models: ["claude-haiku-4-5"], body })).body);
    answers.push((await est("eval", { annotation_ids: [baseline.body.id, slow.body.id] })).body);
    for (const action of ["run", "dry_run"]) answers.push((await est(action, { conversation_id: turnA.conversation_id })).body);
  });
  // a body column appears only inside octet_length (read from the record header) or json_extract (in SQLite): never a value handed to JS
  const bodyRefs = sqls.flatMap((s) => [...s.replace(/octet_length\(\w+\.request_json\)|json_extract\(\w+\.request_json, '\$\.max_tokens'\)/g, "").matchAll(/\b(request_json|response_json|delta_json)\b/g)].map(() => s));
  expect(bodyRefs).toEqual([]);
  const stored = c.db.prepare("select octet_length(request_json) as bytes, request_json from requests where id = ?").get(turnA.id) as Obj;
  const out = JSON.parse(stored.request_json).max_tokens ?? 4096;
  const [client, forwarded, evalEst, run, dry] = answers as [Obj, Obj, Obj, Obj, Obj];
  // run and dry-run: one reflection call (both attempts) per chunk the pass may ask (one per unreflected turn at most, four at most), each at a full 12,000-character chunk plus the prompt (M10 Stage 1b)
  const unreflected = (c.db.prepare("select count(*) as n from turns t join conversations v on v.id = t.conversation_id where t.conversation_id = ? and t.idx > v.reflected_through").get(turnA.conversation_id) as Obj).n as number;
  expect(unreflected).toBeGreaterThan(0);
  const reflectionCall = { call: "reflection", model: "claude-haiku-4-5", input_tokens: 2 * Math.ceil(15_000 / 3), output_tokens: 4096, usd: expect.any(Number) };
  expect(dry.parts).toEqual(Array.from({ length: Math.min(4, unreflected) }, () => reflectionCall));
  expect(run.parts.slice(0, dry.parts.length)).toEqual(dry.parts);
  expect((await est("dry_run", { conversation_id: turnA.conversation_id, from_turn: 1, to_turn: 1 })).body.parts).toEqual([reflectionCall]); // one turn: one chunk
  expect(client.parts).toEqual([{ call: "completion", model: "claude-haiku-4-5", input_tokens: Math.ceil(stored.bytes / 3), output_tokens: out, usd: expect.any(Number) }]);
  expect(forwarded.parts[0].input_tokens).toBeGreaterThan(client.parts[0].input_tokens); // the stored memory block is counted
  // memory_baseline: with memory (the blocks) and without, on the served model; the slow flag: one compare on the served model
  expect(evalEst.parts.map((p: Obj) => [p.model, p.input_tokens])).toEqual([
    ["claude-sonnet-4-5", forwarded.parts[0].input_tokens], ["claude-sonnet-4-5", client.parts[0].input_tokens], ["claude-sonnet-4-5", forwarded.parts[0].input_tokens],
  ]);
  // a request with no stored body: compare on the forwarded body is refused with the rebuild's reason, the client body has nothing to send
  c.db.prepare("update requests set request_json = null where id = ?").run(turnA.id);
  expect(await est("compare", { request_id: turnA.id, models: ["claude-haiku-4-5"], body: "forwarded" })).toMatchObject({ status: 409, body: { error: expect.stringMatching(/no stored body/) } });
});

test("GET estimate: a body param over 4,096 characters is a JSON 400 naming the field (an ASCII body; the page refuses a longer encoded one before asking, see ui-lib)", async () => {
  const c = await start();
  const r = await c.get(`/estimate?action=preview&body=${encodeURIComponent(JSON.stringify({ q: "x".repeat(5000) }))}`);
  expect(r).toEqual({ status: 400, body: { error: "body: at most 4096 characters (keep the form small)" } });
});

test("POST spend/allow raises today's limit on the overview; a bad amount → 400 (M10.5 §2.3-2.4)", async () => {
  const c = await start();
  c.config.spend = { warn_usd: 1, hard_usd: 3 };
  expect((await c.get("/overview?range=1d")).body.spend_today).toMatchObject({ spent: 0, warn_usd: 1, hard_usd: 3, allowed_usd: 0, limit_usd: 3 });
  const allowed = await c.post("/spend/allow", { usd: 2 });
  expect(allowed.status).toBe(200);
  expect(allowed.body).toMatchObject({ allowed_usd: 2, limit_usd: 5 });
  expect((await c.get("/overview?range=1d")).body.spend_today).toMatchObject({ allowed_usd: 2, limit_usd: 5 });
  for (const usd of [0, -1, 101, "2"]) expect((await c.post("/spend/allow", { usd })).status).toBe(400);
  expect(c.events().filter((e) => e.code === "spend.allowed")).toHaveLength(1);
});
