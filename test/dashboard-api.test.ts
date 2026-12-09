import { test, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { METRICS } from "../src/dashboard/metrics.ts";
import * as q from "../src/dashboard/queries.ts";
import { spentToday } from "../src/dashboard/spend.ts";
import type { MemoryInput } from "../src/memory/store.ts";
import { startCommons } from "./helpers/mock-upstream.ts";
import { rebuildRequests, type FixtureLine } from "./helpers/replay.ts";
import { capture, planViolations } from "./helpers/plans.ts";
import { seed } from "./helpers/seed.ts";
import { readRoutes } from "../src/dashboard/api.ts";
import { recordJudgment } from "../src/router.ts";
import { JEV_PROMPT_VERSION } from "../src/jev.ts";
import { buildBaseline, writeBaseline } from "../src/baseline.ts";
import type { DatabaseSync } from "node:sqlite";

const fixture = readFileSync("fixtures/claude-code-loop.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l) as FixtureLine);
const SMALL = { requests: 600, bigBodies: 3, conversations: 40, memories: 60, audits: 120, contextItems: 300, events: 200 };
type Obj = Record<string, any>;

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

/** Commons on a seeded database (or a replay), with a dashboard session; `api(path)` answers { status, headers, body }. */
async function start(opts: { seeded?: boolean; memory?: MemoryInput[] } = {}) {
  const db = openDb(":memory:");
  if (opts.seeded !== false) seed(db, SMALL);
  const c = await startCommons(fixture, { db, uiDir: mkdtempSync(join(tmpdir(), "commons-ui-")), ...(opts.memory ? { memory: { enabled: true, seed: opts.memory } } : {}) });
  open.push(c);
  const raw = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Obj; text: string }>((ok, fail) => {
      const req = request({ host: "127.0.0.1", port: c.port, path, headers: { host: `127.0.0.1:${c.port}`, ...headers } }, (res) => {
        const chunks: Buffer[] = []; // decoded once: a chunk may end inside a multi-byte character
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString() }));
      });
      req.on("error", fail);
      req.end();
    });
  const login = await raw(`/_commons/?t=${c.dashboard!.oneTimeToken()}`);
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  const api = async (path: string) => {
    const r = await raw(`/_commons/api/v1${path}`, { cookie });
    return { ...r, body: r.headers["content-type"] === "application/json" ? JSON.parse(r.text) : r.text };
  };
  return { ...c, api };
}

const ROUTES = [
  "/overview", "/overview?range=1d&tz=Asia/Jerusalem", "/overview?range=30d", "/inbox", "/conversations", "/conversations/cv_seed_1", "/requests/rq_seed_5",
  "/requests/rq_seed_5?full=1", "/requests/rq_seed_5/forwarded", "/memories", "/memories/mem_seed_1", "/reflection/runs", "/reflection/runs/ref_seed_0", "/cost", "/cost?group=model&range=30d",
  "/models", "/compare/groups/cg_seed_0", "/errors", "/annotations", "/annotations/export.jsonl", "/eval/runs", "/eval/runs/ev_run_seed", "/settings", "/reflection/status",
  "/metrics", "/metrics?names=error_rate,cache_breaks&group=profile&range=30d&tz=Asia/Jerusalem",
];

test("GET metrics?group=config returns the groups", async () => {
  const c = await start();
  const hashes = (c.db.prepare("select config_hash from engine_runs where id in ('run_seed_a', 'run_seed_b')").all() as Obj[]).map((r) => r.config_hash);
  const r = await c.api("/metrics?names=agent_spend_usd&group=config&range=30d");
  expect(r.status).toBe(200);
  expect(r.body.group).toBe("config");
  const groups = r.body.metrics.agent_spend_usd.groups as Obj;
  expect(Object.keys(groups).length).toBeGreaterThan(0);
  for (const [k, v] of Object.entries(groups)) {
    expect(hashes).toContain(k);
    expect(v).toEqual(expect.any(Number));
  }
});

test("every §9.2 route answers on a seeded db; unknown route 404", async () => {
  const c = await start();
  for (const path of ROUTES) {
    const r = await c.api(path);
    expect(r.status, `${path}: ${r.text.slice(0, 200)}`).toBe(200);
  }
  for (const path of ["/nothing", "/conversations/cv_none", "/requests/rq_none", "/memories/mem_none", "/reflection/runs/ref_none", "/compare/groups/cg_none", "/eval/runs/none"]) {
    const r = await c.api(path);
    expect(r.status, path).toBe(404);
    expect(r.body.error).toEqual(expect.any(String));
  }
  // D1: per-profile figures side by side
  const o = (await c.api("/overview?range=30d")).body;
  expect(Object.keys(o.profiles)).toEqual(expect.arrayContaining(["agent", "librechat", "openwebui"]));
  for (const p of ["agent", "librechat", "openwebui"]) expect(o.profiles[p]).toEqual({ requests: expect.any(Number), turns: expect.any(Number), cost: expect.any(Object), context: expect.any(Object), open_flags: expect.any(Number) });
  expect(o.profiles.librechat.requests).toBeGreaterThan(0);
  for (const t of o.top_conversations) expect(t).toEqual({ id: expect.any(String), cost: expect.any(Number), unknown_rows: expect.any(Number) }); // unknown never shown as $0 (§7.2)
  const settings = (await c.api("/settings")).body;
  expect(settings.config.providers.anthropic).toEqual({ kind: "anthropic", url: expect.any(String), key: true }); // presence only
  expect(JSON.stringify(settings)).not.toContain("sk-ant-fake1");
  const metrics = (await c.api("/metrics?range=30d")).body;
  expect(Object.keys(metrics.metrics)).toHaveLength(58); // 53 + memory Stage 1's five sensors
  expect(metrics.metrics.agent_spend_usd.value).toBeGreaterThan(0);
  expect(Object.keys((await c.api("/metrics?names=error_rate&group=profile&range=30d")).body.metrics.error_rate.groups)).toEqual(expect.arrayContaining(["agent", "librechat", "openwebui"]));
  const inbox = (await c.api("/inbox")).body;
  expect(inbox.threshold_breaches.every((b: Obj) => b.warn === true && typeof b.name === "string")).toBe(true);
  expect(inbox.conversation_splits).toEqual(expect.any(Array));
  expect((await c.api("/settings")).body.dashboard_api_ms_p95).toEqual(expect.objectContaining({ value: expect.any(Number) }));
  const exported = (await c.api("/annotations/export.jsonl")).text.trim().split("\n").map((l: string) => JSON.parse(l));
  expect(exported.length).toBe((c.db.prepare("select count(*) as n from annotations").get() as Obj).n);
  expect(exported.find((l: Obj) => l.annotation.target_kind === "request").request).toMatchObject({ delta: expect.any(Object), meta: expect.any(Object), context_items: expect.any(Array) });
});

test("each list: filters (client, profile, project, model, dates, has_error, has_flag, min_cost, q), cursor round trip with no duplicates or gaps at equal timestamps, limit 201 → 400 naming limit", async () => {
  const c = await start();
  // five conversations with the very same last_at, and memories with the same updated_at: the cursor's id breaks the tie
  for (let i = 0; i < 5; i++) {
    c.db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values (?, 'k', 'other', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')").run(`cv_tie_${i}`);
    c.db.prepare(`insert into memories(id, kind, project, title, content, state, valid_from, confidence, created_at, updated_at) values (?, 'fact', null, 't', 'c', 'active', '2026-10-01', 50, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`).run(`mem_tie_${i}`);
  }
  const all = (await c.api("/conversations?limit=200")).body.items as Obj[];
  expect(all.length).toBe(45);
  const filtered = async (query: string) => (await c.api(`/conversations?limit=200&${query}`)).body.items as Obj[];
  const ids = (xs: Obj[]) => xs.map((x) => x.id);
  for (const [query, keep] of [
    ["client=claude_code", (x: Obj) => x.client === "claude_code"],
    ["profile=librechat", (x: Obj) => x.profile === "librechat"],
    ["project=alpha", (x: Obj) => x.project === "alpha"],
    ["has_error=1", (x: Obj) => x.errors > 0],
    ["has_error=false", (x: Obj) => x.errors === 0],
    ["has_flag=1", (x: Obj) => x.flags > 0],
    ["min_cost=0.05", (x: Obj) => x.cost >= 0.05],
    ["from=2026-10-01T00:00:00.000Z", (x: Obj) => x.last_at >= "2026-10-01T00:00:00.000Z"],
    ["to=2026-10-01", (x: Obj) => x.first_at < "2026-10-02T00:00:00.000Z"],
  ] as const) {
    const got = await filtered(query);
    expect(ids(got), query).toEqual(ids(all.filter(keep)));
    expect(got.length, query).toBeGreaterThan(0);
  }
  const withModel = new Set((c.db.prepare("select distinct conversation_id as id from requests where served_model = 'gpt-5-codex'").all() as Obj[]).map((r) => r.id));
  expect(ids(await filtered("model=gpt-5-codex"))).toEqual(ids(all.filter((x) => withModel.has(x.id))));
  expect(ids(await filtered("q=for%20cv_seed_3%25"))).toEqual([]); // % is a literal in q, not a wildcard
  expect(ids(await filtered("q=for%20cv_seed_33"))).toEqual(["cv_seed_33"]);
  expect((await filtered("min_cost=0.05")).every((x) => x.cost >= 0.05)).toBe(true);

  // cursor round trips: pages of 3 (7 for min_cost) walk every row once, in order
  const walk = async (path: string, size: number) => {
    const seen: Obj[] = [];
    let next: string | null = null;
    do {
      const page: Obj = (await c.api(`${path}${path.includes("?") ? "&" : "?"}limit=${size}${next ? `&cursor=${next}` : ""}`)).body;
      expect(page.items.length).toBeLessThanOrEqual(size);
      seen.push(...page.items);
      next = page.next;
    } while (next);
    return ids(seen);
  };
  expect(await walk("/conversations", 3)).toEqual(ids(all));
  expect(await walk("/conversations?min_cost=0.05", 7)).toEqual(ids(all.filter((x) => x.cost >= 0.05)));
  for (const path of ["/memories", "/reflection/runs", "/annotations", "/annotations?status=open"]) {
    const whole = ids((await c.api(`${path}${path.includes("?") ? "&" : "?"}limit=200`)).body.items);
    expect(new Set(whole).size).toBe(whole.length);
    expect(await walk(path, 3), path).toEqual(whole);
  }
  const memories = ids((await c.api("/memories?limit=200")).body.items);
  expect(memories.filter((id) => id.startsWith("mem_tie_"))).toEqual(["mem_tie_4", "mem_tie_3", "mem_tie_2", "mem_tie_1", "mem_tie_0"]);
  expect((await c.api("/memories?unassigned=1&limit=200")).body.items.every((m: Obj) => m.project === "_unassigned")).toBe(true);
  expect((await c.api("/memories?source=cli&limit=200")).body.items.every((m: Obj) => m.source === "cli")).toBe(true);
  expect((await c.api("/reflection/runs?failure=parse")).body.items.every((r: Obj) => r.failure === "parse")).toBe(true);
  expect((await c.api("/reflection/runs?failure=partial")).body.items.every((r: Obj) => r.partial && r.failure === null)).toBe(true);

  for (const [path, field] of [
    ["/conversations?limit=201", "limit"], ["/memories?limit=0", "limit"], ["/annotations?limit=201", "limit"], ["/reflection/runs?limit=x", "limit"],
    ["/conversations?cursor=nope", "cursor"], ["/conversations?has_error=maybe", "has_error"], ["/conversations?from=yesterday", "from"], ["/overview?tz=Mars/Base", "tz"],
    ["/overview?range=2d", "range"], ["/memories?state=gone", "state"], ["/cost?group=week", "group"], ["/memories?project=a&global=1", "project"],
    ["/metrics?names=error_rate,nope", "names"], ["/metrics?group=day", "group"],
  ]) {
    const r = await c.api(path!);
    expect(r.status, path).toBe(400);
    expect(r.body.error, path).toMatch(new RegExp(`^${field}: `));
  }
});

test("requests/:id: bodies over 1 MB truncated with truncated true; ?full=1 returns the whole masked body", async () => {
  const c = await start();
  const big = JSON.stringify({ messages: [{ role: "user", content: "y".repeat(1_500_000) }] });
  c.db.prepare("update requests set request_json = ? where id = 'rq_seed_5'").run(big);
  const r = (await c.api("/requests/rq_seed_5")).body;
  expect(r.request_body).toEqual({ text: big.slice(0, 1024 * 1024), truncated: true, length: big.length });
  // the cut is 1 MiB of UTF-8 ending on a character: "€" is 3 bytes, so 349,525 whole ones (1,048,575 bytes), never a broken one
  c.db.prepare("update requests set response_json = ? where id = 'rq_seed_6'").run("€".repeat(400_000)); // another request: rq_seed_5's bodies are read whole below
  const euro = (await c.api("/requests/rq_seed_6")).body.response_body;
  expect(euro).toEqual({ text: "€".repeat(349_525), truncated: true, length: 1_200_000 });
  expect(r.response_body.truncated).toBe(false);
  expect(JSON.parse(r.response_body.text)).toEqual({ content: [{ type: "text", text: "answer 5" }] });
  expect(r.response_body).toMatchObject({ truncated: false, length: r.response_body.text.length });
  expect(r.request).toMatchObject({ id: "rq_seed_5", provider_kind: expect.any(String), context_items: expect.any(Array) });
  const full = await c.api("/requests/rq_seed_5?full=1");
  expect(full.headers["content-disposition"]).toBe('attachment; filename="rq_seed_5.json"');
  expect(full.headers["cache-control"]).toBe("no-store");
  expect(JSON.parse(full.text).request).toEqual(JSON.parse(big));
});

test("list queries never read request_json/response_json (spy on the SQL: no body column outside requests/:id and export)", async () => {
  const c = await start();
  const seen: string[] = [];
  const prepare = c.db.prepare.bind(c.db);
  c.db.prepare = ((sql: string) => (seen.push(sql), prepare(sql))) as typeof c.db.prepare;
  for (const path of ROUTES.filter((p) => !p.startsWith("/requests/") && !p.startsWith("/annotations/export"))) expect((await c.api(path)).status, path).toBe(200);
  expect(seen.length).toBeGreaterThan(30);
  for (const sql of seen) {
    expect(sql).not.toMatch(/request_json|response_json|delta_json/); // the context status is request_meta.context_status (schema v2)
    expect(sql).not.toMatch(/\br\.\*|select \* from requests/);
  }
  seen.length = 0;
  await c.api("/annotations/export.jsonl"); // export reads the masked delta, never the bodies
  for (const sql of seen) expect(sql).not.toMatch(/request_json|response_json/);
});

test("EXPLAIN QUERY PLAN: every list and metric query reads requests through a covering index (or one row by its id), never scanning the table", async () => {
  const c = await start();
  const seen = new Set<string>();
  const prepare = c.db.prepare.bind(c.db);
  c.db.prepare = ((sql: string) => (seen.add(sql), prepare(sql))) as typeof c.db.prepare;
  for (const path of ROUTES.filter((p) => !p.startsWith("/requests/") && !p.startsWith("/annotations/export"))) expect((await c.api(path)).status, path).toBe(200);
  for (const f of Object.values(METRICS)) f(c.db, { from: "2026-01-01", to: "2026-12-31", tz: "UTC" });
  spentToday(c.db, "UTC");
  c.db.prepare = prepare;
  const plan = (sql: string) => (prepare(`explain query plan ${sql}`).all() as { detail: string }[]).map((p) => p.detail);
  let reads = 0;
  for (const sql of seen)
    for (const d of plan(sql).filter((x) => /^(SCAN|SEARCH) (r|l|requests)\b/.test(x))) {
      reads++;
      // a covering index never touches the row; the only row reads are single rows by id, for columns stored before the bodies
      expect(d, sql).toMatch(/USING COVERING INDEX|USING INDEX sqlite_autoindex_requests_1 \(id=\?\)/);
    }
  expect(reads).toBeGreaterThan(20);
  const window = { fromIso: "2026-01-01T00:00:00Z", toIso: "2027-01-01T00:00:00Z" };
  const sqlOf = (f: () => unknown) => {
    const mine: string[] = [];
    c.db.prepare = ((sql: string) => (mine.push(sql), prepare(sql))) as typeof c.db.prepare;
    f();
    c.db.prepare = prepare;
    return mine[0]!;
  };
  for (const f of [() => q.windowRows(c.db, window), () => q.turnStarts(c.db, window), () => spentToday(c.db, "UTC")])
    expect(plan(sqlOf(f)).join(" | ")).toMatch(/SEARCH r USING COVERING INDEX requests_window \(at>\? AND at<\?\)/);
  // M7 Task 5 step 3: the Models & routing fallbacks query reads events through events_kind_at (dashboard-api.md)
  const fallbacks = [...seen].find((sql) => sql.includes("kind = 'fallback'"))!;
  expect(plan(fallbacks).join(" | ")).toMatch(/SEARCH events USING INDEX events_kind_at \(kind=\? AND at>\? AND at<\?\)/);
});

test("models: two fallback.rate_limited events from A and one fallback.cooldown from A in the window → fallbacks [{ model A, count 3, lastReason cooldown }]; events outside the window are not counted", async () => {
  const c = await start();
  const ins = c.db.prepare("insert into events(id, at, run_id, kind, code, owner, json) values (?, ?, ?, 'fallback', ?, 'provider', ?)");
  const now = Date.now();
  const at = (ago: number) => new Date(now - ago).toISOString();
  const json = (from: string, reason: string) => JSON.stringify({ from, to: "claude-b", status: reason === "cooldown" ? null : 429, retry_after: null, tier: "balanced" });
  ins.run("ev_f1", at(3_000), c.run.id, "fallback.rate_limited", json("claude-a", "rate_limited"));
  ins.run("ev_f2", at(2_000), c.run.id, "fallback.rate_limited", json("claude-a", "rate_limited"));
  ins.run("ev_f3", at(1_000), c.run.id, "fallback.cooldown", json("claude-a", "cooldown"));
  ins.run("ev_f4", "2020-01-01T00:00:00.000Z", c.run.id, "fallback.unavailable", json("claude-old", "unavailable"));
  expect((await c.api("/models?range=7d")).body.fallbacks).toEqual([{ model: "claude-a", count: 3, lastReason: "cooldown", lastAt: at(1_000) }]);
  expect(q.models(c.db, c.config, { from: "2020-01-01", to: "2020-01-02", tz: "UTC", fromIso: "2020-01-01T00:00:00.000Z", toIso: "2020-01-02T00:00:00.000Z", days: 1 }).fallbacks).toEqual([{ model: "claude-old", count: 1, lastReason: "unavailable", lastAt: "2020-01-01T00:00:00.000Z" }]);
});

test("conversation detail: turns → requests with route source, provider kind, context items linked to memories, cache-break markers, events", async () => {
  const memory: MemoryInput[] = [
    { kind: "fact", title: "Deploy target", content: "rsync deploys ./build/ to deploy@host:/srv/site/", project: "sync-tools" },
    { kind: "procedure", title: "Dry run first", content: "run sync scripts with --dry-run before a real deploy", project: "sync-tools" },
  ];
  const c = await start({ seeded: false, memory });
  const bodies = rebuildRequests(fixture);
  for (const [i, line] of fixture.entries())
    await (await fetch(c.base + line.endpoint, { method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" }, body: JSON.stringify(bodies[i]) })).text();
  const { id } = c.db.prepare("select conversation_id as id from requests where origin = 'client' limit 1").get() as Obj;
  // a later row of the conversation whose cache read collapsed while its prompt grew; and an event about it
  const last = c.db.prepare("select * from requests where conversation_id = ? and served_model = 'claude-sonnet-4-5' and origin = 'client' order by seq desc limit 1").get(id) as Obj;
  c.db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, usage_input, usage_output, cache_read, cache_write, duration_ms)
    values ('rq_break', ?, 1000, '2099-01-01T00:00:00.000Z', 'messages', 'client', 'claude-sonnet-4-5', 'claude-sonnet-4-5', 'anthropic', 1, ?, 10, 0, 10, 1)`).run(id, last.usage_input + last.cache_read + last.cache_write + 100);
  c.db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values ('rq_break', ?, 1, 'anthropic')").run(c.run.id);
  c.db.prepare("insert into events(id, at, run_id, kind, code, owner, conversation_id, request_id) values ('ev_x', '2099-01-01T00:00:00.000Z', ?, 'error', 'context.failed', 'commons', ?, 'rq_break')").run(c.run.id, id);
  const d = (await c.api(`/conversations/${id}`)).body;
  expect(d.conversation).toMatchObject({ id, project: "sync-tools", project_source: "cwd" });
  expect(d.turns.length).toBe((c.db.prepare("select count(*) as n from turns where conversation_id = ?").get(id) as Obj).n);
  const rows = [...d.turns.flatMap((t: Obj) => t.requests), ...d.unturned];
  expect(rows.length).toBe((c.db.prepare("select count(*) as n from requests where conversation_id = ?").get(id) as Obj).n);
  for (const t of d.turns) expect(t.requests[0].seq).toBe(t.started_seq);
  const client = rows.filter((r: Obj) => r.origin === "client" && r.id !== "rq_break");
  expect(client.every((r: Obj) => r.route_source === "catalog" && r.provider_kind === "anthropic" && r.translated === false)).toBe(true);
  const withItems = rows.filter((r: Obj) => r.context_items.length);
  expect(withItems.length).toBeGreaterThan(0);
  for (const r of withItems) {
    expect(r.context_status).toBe(r.context_items.some((i: Obj) => i.injected) ? "ok" : "empty"); // M7 no-repeat: a repeated hit is an item with injected false on an empty turn
    for (const item of r.context_items) expect(item).toMatchObject({ memory_id: expect.stringMatching(/^mem_/), memory_title: expect.any(String), memory_deleted: false, rank: expect.any(Number), injected: expect.any(Boolean) });
  }
  expect(withItems.flatMap((r: Obj) => r.context_items.map((i: Obj) => i.memory_title))).toEqual(expect.arrayContaining(["Deploy target"]));
  const marked = rows.filter((r: Obj) => r.cache_break).map((r: Obj) => r.id);
  expect(marked).toEqual(["rq_break"]);
  expect(rows.find((r: Obj) => r.id === "rq_break").error).toMatchObject({ code: "context.failed", owner: "commons" });
  expect(d.events.map((e: Obj) => e.id)).toContain("ev_x");
  expect(rows.every((r: Obj) => r.cost === null || typeof r.cost === "number")).toBe(true);
  expect(rows.filter((r: Obj) => r.origin === "client" && r.endpoint === "messages" && r.ok).every((r: Obj) => r.cost !== null)).toBe(true); // priced from the run snapshot
});

test("time zone: day buckets for Asia/Jerusalem across midnight and the DST change", async () => {
  const c = await start({ seeded: false });
  // Israel leaves DST on Sunday 2026-10-25 at 02:00 (+03:00 → +02:00)
  const w = q.windowOf("2026-10-24", "2026-10-26", "Asia/Jerusalem");
  expect(w).toMatchObject({ fromIso: "2026-10-23T21:00:00.000Z", toIso: "2026-10-26T22:00:00.000Z", days: 3 });
  c.db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_tz', 'k', 'other', '2026-10-23T00:00:00Z', '2026-10-27T00:00:00Z')").run();
  const rows: [string, string][] = [
    ["2026-10-23T20:59:00.000Z", "outside"], // Oct 23 23:59 local
    ["2026-10-23T21:30:00.000Z", "2026-10-24"], // 00:30 +03:00
    ["2026-10-24T20:59:00.000Z", "2026-10-24"], // 23:59 +03:00
    ["2026-10-24T22:30:00.000Z", "2026-10-25"], // 01:30 +03:00, before the change
    ["2026-10-25T21:59:00.000Z", "2026-10-25"], // 23:59 +02:00
    ["2026-10-25T22:00:00.000Z", "2026-10-26"], // midnight +02:00
    ["2026-10-26T21:59:00.000Z", "2026-10-26"],
    ["2026-10-26T22:00:00.000Z", "outside"], // Oct 27 00:00 local
  ];
  rows.forEach(([at], i) => {
    c.db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, usage_input, usage_output, cache_read, cache_write, cost_usd, duration_ms)
      values (?, 'cv_tz', ?, ?, 'messages', 'client', 'm', 'm', 'anthropic', 1, 1, 1, 0, 0, 1, 1)`).run(`rq_tz_${i}`, i + 1, at);
    c.db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values (?, ?, 1, 'anthropic')").run(`rq_tz_${i}`, c.run.id);
  });
  const byDay = Object.fromEntries(q.cost(c.db, w, "day").groups.map((g) => [g.key, g.agent]));
  expect(byDay).toEqual({ "2026-10-24": 2, "2026-10-25": 2, "2026-10-26": 2 }); // $1 reported per row
  expect(q.windowOf("2026-03-27", "2026-03-27", "Asia/Jerusalem")).toMatchObject({ fromIso: "2026-03-26T22:00:00.000Z", toIso: "2026-03-27T21:00:00.000Z" }); // the spring change
});

test("inbox baseline sample: 5 distinct turn-starting requests with an injected memory, drawn at random, stable within an ISO week", async () => {
  const c = await start();
  const week = q.isoWeek(new Date());
  const monday = Date.parse(week.start);
  const sample = (t: number) => q.baselineSample(c.db, new Date(t)).map((s) => s.request_id);
  const a = sample(monday + 3_600_000);
  expect(a).toHaveLength(5);
  expect(new Set(a).size).toBe(5);
  expect(sample(monday + 6.9 * 86_400_000)).toEqual(a); // same ISO week, same five
  const next = sample(monday + 7.5 * 86_400_000);
  expect(next).toHaveLength(5);
  expect(next).not.toEqual(a);
  for (const id of [...a, ...next]) {
    const r = c.db.prepare("select r.at from requests r join turns t on t.conversation_id = r.conversation_id and t.started_seq = r.seq where r.id = ?").get(id) as Obj | undefined;
    expect(r, `${id} starts a turn`).toBeDefined();
    expect((c.db.prepare("select count(*) as n from context_items where request_id = ? and injected = 1").get(id) as Obj).n).toBeGreaterThan(0);
  }
  for (const id of a) expect((c.db.prepare("select at from requests where id = ?").get(id) as Obj).at < week.start).toBe(true);
  // not the first five by time or id: drawn
  const pool = (c.db.prepare(`select r.id from requests r join turns t on t.conversation_id = r.conversation_id and t.started_seq = r.seq
    where r.at < ? and exists (select 1 from context_items ci where ci.request_id = r.id and ci.injected = 1) order by r.at`).all(week.start) as Obj[]).map((r) => r.id);
  expect(pool.length).toBeGreaterThan(20);
  expect(a).not.toEqual(pool.slice(0, 5));
  const inbox = (await c.api("/inbox")).body;
  expect(inbox.baseline_sample.map((s: Obj) => s.request_id)).toEqual(q.baselineSample(c.db).map((s) => s.request_id));
  expect(inbox.baseline_sample[0].memory_ids.length).toBeGreaterThan(0);
  expect(inbox.unassigned.length).toBeGreaterThan(0);
  expect(inbox.parked.length).toBeGreaterThan(0);
});

test("overview: every configured profile and agent side by side, empty ones too; a flag counts for its request's profile", async () => {
  const c = await start({ seeded: false });
  const config = { ...c.config, clients: { librechat: {}, openwebui: {} } } as unknown as typeof c.config;
  const empty = q.overview(c.db, config, q.rangeWindow("7d", "UTC"));
  expect(Object.keys(empty.profiles).sort()).toEqual(["agent", "librechat", "openwebui"]);
  expect(empty.profiles.openwebui).toEqual({ requests: 0, turns: 0, cost: { agent: 0, side: 0, overhead: 0, unknown_rows: 0 }, context: { ok: 0, cached: 0, empty: 0, timeout: 0, error: 0, skipped: 0, budget: 0 }, open_flags: 0 });
  // a librechat request recorded in cv_side (whose first writer was openwebui): the flag is librechat's
  const now = new Date().toISOString();
  c.db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_side', 'cv_side', 'other', ?, ?)").run(now, now);
  c.db.prepare("insert into conversation_meta(conversation_id, profile, project_source) values ('cv_side', 'openwebui', 'profile')").run();
  c.db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream, duration_ms)
    values ('rq_side', 'cv_side', 1, ?, 'chat_completions', 'client', 'side', 'm', 'm', 'openai', 0, 1)`).run(now);
  c.db.prepare("insert into request_meta(request_id, run_id, ok, profile, provider_kind) values ('rq_side', ?, 1, 'librechat', 'openai')").run(c.run.id);
  c.db.prepare("insert into annotations(id, target_kind, target_id, label, created_at) values ('an_x', 'request', 'rq_side', 'bad_answer', ?)").run(now);
  const o = q.overview(c.db, config, q.rangeWindow("7d", "UTC"));
  expect(o.profiles.librechat).toMatchObject({ requests: 1, open_flags: 1 });
  expect(o.profiles.openwebui!.open_flags).toBe(0);
});

test("every metric and list query plan uses an index and no body column (small seed)", async () => {
  const c = await start();
  const ids: Record<string, string> = {
    "/baselines/:name": withBaseline(c),
    "/conversations/:id": "cv_seed_1", "/memories/:id": "mem_seed_1", "/reflection/runs/:id": "ref_seed_0", "/compare/groups/:id": "cg_seed_0", "/eval/runs/:id": "ev_run_seed",
  };
  // every GET route but the three that read bodies by design (requests/:id, its rebuilt body, the export's delta), and every metric
  const gets = readRoutes({} as never).filter((r) => r.method === "GET" && !r.path.startsWith("/requests/") && !r.path.startsWith("/annotations/export"));
  const sqls = await capture(c.db, async () => {
    for (const r of gets) {
      const path = `${r.path.replace(/:id|:name/, ids[r.path] ?? "")}${r.path === "/memories/preview" ? "?q=memory" : r.path === "/settings" ? "?sizes=1" : ""}`;
      expect((await c.api(path)).status, path).toBe(200);
    }
    for (const f of Object.values(METRICS)) f(c.db, { from: "2026-01-01", to: "2026-12-31", tz: "UTC" });
    spentToday(c.db, "UTC");
  });
  const { violations, reads } = planViolations(c.db, sqls);
  expect(violations).toEqual([]);
  expect(reads).toBeGreaterThan(20);
  // table sizes walk every page (dbstat): computed only when asked for
  const plain = (await c.api("/settings")).body;
  expect(plain.tables.every((t: Obj) => t.bytes === null)).toBe(true);
  expect((await c.api("/settings?sizes=1")).body.tables.find((t: Obj) => t.name === "requests").rows).toBeGreaterThan(0);
});

test("a metrics call with all 33 names and group=profile issues at most one window read per window (query counter)", async () => {
  const c = await start();
  const runs = new Map<string, number>();
  const prepare = c.db.prepare.bind(c.db);
  c.db.prepare = ((sql: string) => {
    const st = prepare(sql);
    for (const m of ["all", "get"] as const) {
      const f = st[m].bind(st) as (...a: unknown[]) => unknown;
      (st as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => {
        // a window read: a statement given two or more instants; the same statement with the same window must not run twice in one call
        if (a.filter((x) => typeof x === "string" && /^\d{4}-\d\d-\d\dT/.test(x)).length >= 2) runs.set(`${sql}|${JSON.stringify(a)}`, (runs.get(`${sql}|${JSON.stringify(a)}`) ?? 0) + 1);
        return f(...a);
      };
    }
    return st;
  }) as typeof c.db.prepare;
  for (const path of ["/metrics?group=profile&range=30d", "/inbox"]) {
    runs.clear();
    expect((await c.api(path)).status, path).toBe(200);
    expect(runs.size, path).toBeGreaterThan(5);
    expect([...runs].filter(([, n]) => n > 1).map(([k]) => k.slice(0, 120)), path).toEqual([]);
  }
}, 30_000);

test("conversations/:id pages its timeline by seq: the pages hold every request once, cache-break markers across a page edge; settings row counts kept 60 s", async () => {
  const c = await start({ seeded: false });
  const bodies = rebuildRequests(fixture);
  for (const [i, line] of fixture.entries())
    await (await fetch(c.base + line.endpoint, { method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" }, body: JSON.stringify(bodies[i]) })).text();
  const { id } = c.db.prepare("select conversation_id as id from requests where origin = 'client' limit 1").get() as Obj;
  const last = c.db.prepare("select * from requests where conversation_id = ? and served_model = 'claude-sonnet-4-5' and origin = 'client' order by seq desc limit 1").get(id) as Obj;
  // the break compares with the model's previous client row, which a page of 1 puts on the page before
  c.db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, usage_input, usage_output, cache_read, cache_write, duration_ms)
    values ('rq_break', ?, 1000, '2099-01-01T00:00:00.000Z', 'messages', 'client', 'claude-sonnet-4-5', 'claude-sonnet-4-5', 'anthropic', 1, ?, 10, 0, 10, 1)`).run(id, last.usage_input + last.cache_read + last.cache_write + 100);
  c.db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values ('rq_break', ?, 1, 'anthropic')").run(c.run.id);
  const flat = (d: Obj) => [...d.turns.flatMap((t: Obj) => t.requests), ...d.unturned].sort((a: Obj, b: Obj) => a.seq - b.seq);
  const whole = (await c.api(`/conversations/${id}?limit=200`)).body;
  expect(whole.next).toBeNull();
  const total = (c.db.prepare("select count(*) as n from requests where conversation_id = ?").get(id) as Obj).n;
  expect(flat(whole)).toHaveLength(total);
  for (const size of [1, 4]) {
    const pages: Obj[] = [];
    for (let next = ""; ; ) {
      const r = await c.api(`/conversations/${id}?limit=${size}${next ? `&cursor=${next}` : ""}`);
      expect(r.status).toBe(200);
      pages.push(r.body);
      if (!r.body.next) break;
      next = r.body.next;
    }
    expect(pages).toHaveLength(Math.ceil(total / size));
    expect(pages.flatMap(flat)).toEqual(flat(whole));
    expect(pages.flatMap((p) => p.tool_calls)).toEqual(whole.tool_calls);
    expect(pages.flatMap(flat).filter((r: Obj) => r.cache_break).map((r: Obj) => r.id)).toEqual(["rq_break"]);
  }
  expect((await c.api(`/conversations/${id}?cursor=${Buffer.from("x|y").toString("base64url")}`)).status).toBe(400);
  // settings: the table counts of the first call serve the next minute
  const counts: string[] = [];
  const prepare = c.db.prepare.bind(c.db);
  c.db.prepare = ((sql: string) => (/^select count\(\*\) as n from "/.test(sql) && counts.push(sql), prepare(sql))) as typeof c.db.prepare;
  const first = (await c.api("/settings")).body.tables;
  expect(counts.length).toBeGreaterThan(10);
  counts.length = 0;
  expect((await c.api("/settings")).body.tables).toEqual(first);
  expect(counts).toEqual([]);
}, 30_000);

test("stage 6 reads: reflection/status lists parked conversations and maintenance events; annotations?id finds one flag; cost carries each engine run's price snapshot", async () => {
  const c = await start();
  c.db.prepare("update conversations set last_failure = 'save' where id = 'cv_seed_2'").run();
  const status = (await c.api("/reflection/status")).body;
  expect(status.parked.map((p: Obj) => p.id)).toContain("cv_seed_2");
  expect(status.parked.every((p: Obj) => p.last_failure === "save")).toBe(true);
  expect(status.maintenance.length).toBeGreaterThan(0);
  expect(status.maintenance.every((e: Obj) => e.kind === "maintenance" && "message" in e && "json" in e)).toBe(true);
  const ats = status.maintenance.map((e: Obj) => e.at);
  expect(ats).toEqual([...ats].sort().reverse());
  expect((await c.api("/annotations?id=an_seed_1")).body.items.map((a: Obj) => a.id)).toEqual(["an_seed_1"]);
  // review round 1: a memory target or ref that no longer exists is marked deleted; bindings carry their expiry
  c.db.prepare("insert into annotations(id, target_kind, target_id, label, ref_id, created_at) values ('an_gone', 'memory', 'mem_none', 'memory_wrong', 'mem_seed_1', ?)").run(new Date().toISOString());
  expect((await c.api("/annotations?id=an_gone")).body.items[0]).toMatchObject({ target_deleted: 1, ref_deleted: 0 });
  expect((await c.api("/annotations?id=an_seed_1")).body.items[0]).toMatchObject({ target_deleted: null, ref_deleted: null });
  c.db.prepare("update conversations set bound_model = 'claude-haiku-4-5', bound_at = '2026-10-01T10:00:00.000Z' where id = 'cv_seed_3'").run();
  expect((await c.api("/models")).body.bindings.find((b: Obj) => b.conversation_id === "cv_seed_3")).toMatchObject({ bound_at: "2026-10-01T10:00:00.000Z", expires_at: "2026-10-02T10:00:00.000Z" });
  const runs = (await c.api("/cost?range=30d")).body.runs;
  expect(runs.length).toBeGreaterThan(0);
  expect(runs[0]).toEqual({ id: expect.any(String), version: expect.any(String), started_at: expect.any(String), prices: expect.any(Object) });
  expect(runs.find((r: Obj) => r.id === c.run.id).prices["claude-sonnet-4-5"]).toMatchObject({ in: 3, out: 15 });
});

test("errors and inbox list the M7 kinds: one fallback, hook and reflection event each appears in the errors groups and in inbox new_error_codes with its kind", async () => {
  const c = await start({ seeded: false });
  const added = [["fallback", "fallback.rate_limited"], ["hook", "hook.session_end"], ["reflection", "reflection.results_withheld"]] as const;
  const insert = c.db.prepare("insert into events(id, at, run_id, kind, code) values (?, ?, ?, ?, ?)");
  added.forEach(([kind, code], i) => insert.run(`ev_m7_${i}`, new Date().toISOString(), c.run.id, kind, code));
  const groups = (await c.api("/errors?range=1d")).body.groups as Obj[];
  expect(added.map(([, code]) => groups.find((g) => g.code === code)?.kind)).toEqual(["fallback", "hook", "reflection"]);
  const codes = (await c.api("/inbox")).body.new_error_codes as Obj[];
  expect(added.map(([, code]) => codes.find((g) => g.code === code)?.kind)).toEqual(["fallback", "hook", "reflection"]);
});

/** One baseline file in a fresh measure.baselines_dir of this server (the config object is the routes' own); returns its name. */
function withBaseline(c: { db: DatabaseSync; config: { measure: { baselines_dir: string } } }): string {
  const dir = mkdtempSync(join(tmpdir(), "commons-baselines-"));
  c.config.measure.baselines_dir = dir;
  const path = writeBaseline(dir, buildBaseline(c.db, { from: "2026-01-01", to: "2026-12-31", tz: "UTC" }, "one", { now: new Date("2026-11-17T10:00:00Z") }));
  return path.split(/[\\/]/).pop()!;
}

test("GET baselines lists and reads files from measure.baselines_dir; a path or a bad name is 400, a missing file 404", async () => {
  const c = await start();
  const name = withBaseline(c);
  expect(name).toBe("2026-11-17-one.json");
  const list = await c.api("/baselines");
  expect(list.body).toEqual({ items: [{ name, label: "one", created_at: "2026-11-17T10:00:00.000Z", range: { from: "2026-01-01", to: "2026-12-31" } }] });
  const one = await c.api(`/baselines/${name}`);
  expect(one.status).toBe(200);
  expect(one.body).toEqual(JSON.parse(readFileSync(join(c.config.measure.baselines_dir, name), "utf8")));
  for (const bad of ["../x.json", join(c.config.measure.baselines_dir, name), "2026-11-17-ONE.json", "notes.txt"]) expect((await c.api(`/baselines/${encodeURIComponent(bad)}`)).status, bad).toBe(400);
  expect((await c.api("/baselines/2026-11-18-none.json")).status).toBe(404);
  c.config.measure.baselines_dir = join(c.config.measure.baselines_dir, "missing");
  expect((await c.api("/baselines")).body).toEqual({ items: [] });
});

test("GET tools on the seeded database: per tool, unused names, oversized results by id", async () => {
  const c = await start();
  // one answered call with an oversized result, and the names offered in its conversation (the seed predates M10.6: its columns are NULL)
  const call = c.db.prepare("select tc.request_id, tc.tool_use_id, tc.name, r.conversation_id from tool_calls tc join requests r on r.id = tc.request_id order by r.at desc limit 1").get() as Obj;
  c.db.prepare("update tool_calls set result_request_id = request_id, result_chars = 50000, result_error = 0 where request_id = ? and tool_use_id = ?").run(call.request_id, call.tool_use_id);
  c.db.prepare("update request_meta set tools_offered = 2, tools_bytes = 900, tools_names = ? where request_id = ?").run(`${call.name},never_called_tool`, call.request_id);
  const r = await c.api("/tools?range=30d");
  expect(r.status).toBe(200);
  const t = r.body;
  expect(Object.keys(t).sort()).toEqual(["def_share", "offered_mean", "oversized", "per_tool", "unused"]);
  expect(t.offered_mean).toBe(2);
  for (const row of t.per_tool) expect(row).toEqual({ name: expect.any(String), calls: expect.any(Number), result_chars_p95: row.name === call.name ? 50000 : null, error_rate: row.name === call.name ? 0 : null, oversized: row.name === call.name ? 1 : 0 });
  expect(t.unused).toEqual(["never_called_tool"]);
  expect(t.oversized).toEqual([{ conversation_id: call.conversation_id, request_id: call.request_id, name: call.name, chars: 50000 }]);
});

test("inbox: oversized_tool_results and searches_per_turn_p95 breaches are listed like other warnings (M10.6 §7)", async () => {
  const c = await start();
  const call = c.db.prepare("select tc.request_id, tc.tool_use_id from tool_calls tc join requests r on r.id = tc.request_id order by r.at desc limit 1").get() as Obj;
  // the seed's newest call sits on the edge of the Inbox's 7 days: move it inside
  c.db.prepare("update requests set at = ? where id = ?").run(new Date(Date.now() - 3_600_000).toISOString(), call.request_id);
  c.db.prepare("update tool_calls set result_request_id = request_id, result_chars = 50000, result_error = 0 where request_id = ? and tool_use_id = ?").run(call.request_id, call.tool_use_id);
  c.config.dashboard.thresholds = { ...c.config.dashboard.thresholds, searches_per_turn_p95: -1 }; // any turn breaches: the seed calls no search tool
  const names = ((await c.api("/inbox")).body.threshold_breaches as Obj[]).map((b) => b.name);
  expect(names).toEqual(expect.arrayContaining(["oversized_tool_results", "searches_per_turn_p95"]));
});

test("GET /routing returns all sections", async () => {
  const c = await start();
  const empty = (await c.api("/routing?range=7d")).body;
  expect(empty).toMatchObject({ savings: expect.objectContaining({ tiers: expect.any(Object) }), cap: expect.objectContaining({ cap_usd: null }), ladder: [], classifier: [], agreement: null, recent: [] });
  const at = new Date().toISOString();
  c.db.prepare("insert into route_decisions(id, conversation_id, at, tier, model, decided_by, reason, family, score, rung, pool, pick, classifier_model, classifier_prompt) values ('rd_l', 'cv_seed_1', ?, 'fast', 'a1', 'model', 'r', 'chat', 1, 1, ?, 'random', 'cls', 'v1')").run(at, JSON.stringify(["a1", "a2"]));
  const outcome = c.db.prepare("insert into route_outcomes(id, conversation_id, decision_id, at, source, model_graded, task, label_ok) values (?, 'cv_seed_1', 'rd_l', ?, ?, 'a1', 'done', 1)");
  outcome.run("ro_r", at, "reflection");
  outcome.run("ro_j", at, "judge");
  const r = await c.api("/routing?range=7d");
  expect(r.status).toBe(200);
  expect(r.body.ladder).toEqual([expect.objectContaining({ family: "chat", rung: 1, model: "a1", conversations: 1 })]);
  expect(r.body.classifier).toEqual([expect.objectContaining({ classifierModel: "cls", classifierPrompt: "v1", decisions: 1 })]);
  expect(r.body.agreement).toEqual({ conversations: 1, agreeTask: 1, agreeLabel: 1 });
  expect(r.body.recent).toEqual([{ at, conversationId: "cv_seed_1", family: "chat", score: 1, rung: 1, poolSize: 2, model: "a1", pick: "random", decidedBy: "model", latestTask: "done" }]);
});

test("GET /conversations/:id lists the route decisions with family and rung, oldest first, and no message text", async () => {
  const c = await start();
  expect((await c.api("/conversations/cv_seed_1")).body.route_decisions).toEqual([]);
  const ins = c.db.prepare("insert into route_decisions(id, conversation_id, at, tier, model, decided_by, reason, confidence, family, rung) values (?, 'cv_seed_1', ?, ?, ?, ?, ?, ?, ?, ?)");
  ins.run("rd_b", "2026-11-02T10:00:00.000Z", "deep", "m-deep", "rules", "long message", null, null, null);
  ins.run("rd_a", "2026-11-01T10:00:00.000Z", "fast", "m-fast", "model", "classifier", 0.9, "chat", 2);
  const rows = (await c.api("/conversations/cv_seed_1")).body.route_decisions as Obj[];
  expect(rows.map((r) => [r.model, r.decided_by, r.family, r.rung])).toEqual([["m-fast", "model", "chat", 2], ["m-deep", "rules", null, null]]);
  expect(Object.keys(rows[0]!).sort()).toEqual(["at", "confidence", "decided_by", "family", "model", "reason", "rung", "tier"]);
});

test("GET /benchmark/candidates ranks the range's conversations without prompt text; a bad top is 400", async () => {
  const c = await start();
  const r = await c.api("/benchmark/candidates?range=30d&top=5");
  expect(r.status).toBe(200);
  expect(Array.isArray(r.body.items)).toBe(true);
  expect(r.body.items.length).toBeLessThanOrEqual(5);
  for (const item of r.body.items) expect(Object.keys(item).sort()).toEqual(expect.arrayContaining(["conversation_id", "marked", "reasons", "score"]));
  expect(JSON.stringify(r.body)).not.toMatch(/prompt_text|"content"/);
  expect((await c.api("/benchmark/candidates?top=0")).status).toBe(400);
});

test("GET /cost has saved_usd and no routing object", async () => {
  const c = await start();
  const body = (await c.api("/cost?range=7d")).body;
  expect(body).toHaveProperty("saved_usd");
  expect(body).not.toHaveProperty("routing");
});

test("GET /routing has jev null without judgments and the summary with them; no field holds message text", async () => {
  const c = await start();
  expect((await c.api("/routing?range=7d")).body.jev).toBeNull();
  const at = new Date().toISOString();
  const answer = { model: "jev-1.14.0", family: "deep" as const, familyP: { chat: 0.1, code: 0.1, deep: 0.8 }, p: [0, 0.1, 0.6, 0.3, 0] as [number, number, number, number, number],
    score: 3.2, confidence: 0.7, opener: 0.02, cheapFails: 0.3, newTask: null, inputTokens: 1000, costUsd: 0.000042 };
  recordJudgment(c.db, { conversationId: "cv_seed_1", at, kind: "first", result: { ok: true, answer, ms: 190 }, rung: 2, boundRung: null, acted: "bind" });
  const jev = (await c.api("/routing?range=7d")).body.jev;
  expect(jev).toEqual({
    calls: 1, failures: 0, p50_ms: 190, p90_ms: 190, cost_usd: 0.000042, by_family: { deep: 1 }, by_rung: { "2": 1 }, openers: 0, provisional_rebinds: 0, upgrades: 0, shadow_down: 0,
    new_task_high: 0, prompt_versions: [JEV_PROMPT_VERSION], by_family_rung: [{ family: "deep", rung: 2, n: 1 }], by_acted: { bind: 1 },
  });
  // every leaf is a number or a known code (family, acted, prompt version): no message text
  const leaves = JSON.stringify(jev).match(/"[^"]*"/g)!.map((s) => s.slice(1, -1));
  const known = new Set([...Object.keys(jev), "deep", "family", "rung", "n", "bind", "2", JEV_PROMPT_VERSION]);
  expect(leaves.filter((s) => !known.has(s))).toEqual([]);
});

test("GET /sensors returns today and alerts", async () => {
  const c = await start({ seeded: false });
  const empty = (await c.api("/sensors")).body;
  expect(empty).toEqual({ today: { turns_detected: 0, reflections_run: 0, candidates_extracted: 0, candidates_admitted: 0, embed_success_rate: null }, alerts: [] });
  // five client chat requests in the last hour and no turn: the no_turns alert (memory Stage 1c)
  const at = new Date(Date.now() - 3_600_000).toISOString();
  c.db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_sensor', 'cv_sensor', 'other', ?, ?)").run(at, at);
  for (let seq = 1; seq <= 5; seq++)
    c.db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream, duration_ms)
      values (?, 'cv_sensor', ?, ?, 'messages', 'client', null, 'm', 'm', 'p', 0, 1)`).run(`req_sensor_${seq}`, seq, at);
  const body = (await c.api("/sensors")).body;
  expect(body.alerts).toEqual([{ code: "sensor.no_turns", message: expect.any(String) }]);
  expect(Object.keys(body.today).sort()).toEqual(["candidates_admitted", "candidates_extracted", "embed_success_rate", "reflections_run", "turns_detected"]);
});
