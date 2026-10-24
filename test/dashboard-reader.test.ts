import { test, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../src/catalog.ts";
import { openDb } from "../src/db.ts";
import { ApiError, Download, readRoutes } from "../src/dashboard/api.ts";
import type { DashboardDeps } from "../src/dashboard/http.ts";
import { startReader, type Reader } from "../src/dashboard/reader.ts";
import { startCommons } from "./helpers/mock-upstream.ts";
import { rebuildRequests, type FixtureLine } from "./helpers/replay.ts";
import { seed } from "./helpers/seed.ts";

const fixture = readFileSync("fixtures/claude-code-loop.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l) as FixtureLine);
const SMALL = { requests: 600, bigBodies: 3, conversations: 40, memories: 60, audits: 120, contextItems: 300, events: 200 };
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

/** A file database (the reader needs a path), removed after the test. */
function fileDb() {
  const dir = mkdtempSync(join(tmpdir(), "commons-reader-"));
  const file = join(dir, "commons.db");
  const db = openDb(file);
  cleanup.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  /** Another connection to the same file, as a restart opens one. */
  const conn = () => {
    const d = openDb(file);
    cleanup.push(() => d.close());
    return d;
  };
  return { db, file, dir, conn };
}

async function serve(opts: Parameters<typeof startCommons>[1]) {
  const c = await startCommons(fixture, { uiDir: mkdtempSync(join(tmpdir(), "commons-ui-")), ...opts });
  cleanup.push(() => c.close());
  const raw = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((ok, fail) => {
      const req = request({ host: "127.0.0.1", port: c.port, path, agent: false, headers: { host: `127.0.0.1:${c.port}`, ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString() }));
      });
      req.on("error", fail);
      req.end();
    });
  const cookie = String((await raw(`/_commons/?t=${c.dashboard!.oneTimeToken()}`)).headers["set-cookie"]).split(";")[0]!;
  const api = (path: string) => raw(`/_commons/api/v1${path}`, { cookie });
  const body = rebuildRequests(fixture)[0];
  const gateway = async () =>
    (await fetch(c.base + fixture[0]!.endpoint, { method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" }, body: JSON.stringify(body) })).status;
  return { ...c, api, gateway };
}

test("a gateway request completes while a deliberately slow dashboard GET is running (Review Focus 1, §4 anti-goal)", async () => {
  const { db } = fileDb();
  // eval_runs as a view that counts to 8 million before answering nothing: GET /eval/runs takes seconds of CPU in SQLite
  db.exec(`drop table eval_runs; create view eval_runs as with recursive n(i) as (select 1 union all select i + 1 from n where i < 8000000)
    select null as id, null as at, null as run_id from n where i < 0`);
  const c = await serve({ db });
  let dashboardDone = false;
  const slow = c.api("/eval/runs").then((r) => ((dashboardDone = true), r));
  const t0 = performance.now();
  expect(await c.gateway()).toBe(200);
  const gatewayMs = performance.now() - t0;
  expect(dashboardDone, `the gateway waited ${gatewayMs.toFixed(0)} ms for the dashboard`).toBe(false);
  const r = await slow;
  expect(r.status).toBe(200);
  expect(JSON.parse(r.text)).toEqual({ items: [] });
}, 30_000);

test("every GET route answers the same through the reader as inline (seeded db, byte-equal JSON)", async () => {
  const { db, file } = fileDb();
  seed(db, SMALL);
  const c = await startCommons(fixture, { db }); // the config and runs only; no dashboard
  cleanup.push(() => c.close());
  const catalog = new Catalog(c.config);
  const reader = startReader(file, { config: c.config, catalog });
  cleanup.push(() => reader.close());
  const inline = new Map(readRoutes({ config: c.config, catalog, db } as DashboardDeps).map((r) => [r.path, r]));
  const cases: [string, Record<string, string>, string][] = [
    ["/overview", {}, ""], ["/overview", {}, "range=1d&tz=Asia%2FJerusalem"], ["/overview", {}, "range=30d"], ["/inbox", {}, ""], ["/conversations", {}, "limit=5"],
    ["/conversations", {}, "min_cost=0.01&has_error=0"], ["/conversations/:id", { id: "cv_seed_1" }, ""], ["/requests/:id", { id: "rq_seed_5" }, ""], ["/requests/:id", { id: "rq_seed_5" }, "full=1"],
    ["/requests/:id/forwarded", { id: "rq_seed_5" }, ""], ["/memories", {}, ""], ["/memories", {}, "q=memory&state=active"], ["/memories/:id", { id: "mem_seed_1" }, ""], ["/reflection/runs", {}, ""],
    ["/reflection/runs/:id", { id: "ref_seed_0" }, ""], ["/cost", {}, ""], ["/cost", {}, "group=model&range=30d"], ["/models", {}, ""], ["/compare/groups/:id", { id: "cg_seed_0" }, ""],
    ["/errors", {}, ""], ["/annotations", {}, ""], ["/annotations/export.jsonl", {}, ""], ["/eval/runs", {}, ""], ["/eval/runs/:id", { id: "ev_run_seed" }, ""], ["/settings", {}, ""],
    ["/metrics", {}, ""], ["/metrics", {}, "names=error_rate,cache_breaks&group=profile&range=30d&tz=Asia%2FJerusalem"],
  ];
  // storage's per-day rate divides by the time since the first request, which moves between the two calls
  const clock = (k: string, v: unknown) => (k === "bytes_per_day" || k === "projected_bytes_30d" ? "(now)" : v);
  const text = (v: unknown) => (v instanceof Download ? `${v.contentType}|${v.filename}|${v.body}` : JSON.stringify(v, clock));
  const want = cases.map(([path, params, query]) => text(inline.get(path)!.handle(params, new URLSearchParams(query), undefined)));
  for (const [i, [path, params, query]] of cases.entries()) expect(text(await reader.read(path, params, query)), `${path}?${query}`).toBe(want[i]);
  // a refusal crosses as the same ApiError
  for (const [path, params, query] of [["/memories/:id", { id: "mem_none" }, ""], ["/cost", {}, "range=2d"]] as const) {
    const err = await reader.read(path, params, query).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(() => inline.get(path)!.handle(params, new URLSearchParams(query), undefined)).toThrow((err as ApiError).message);
  }
}, 30_000);

test("the reader is closed with serve; a worker crash answers 503 to the dashboard and never affects /v1/*", async () => {
  const { file, dir, conn } = fileDb();
  const c = await serve({ db: conn() });
  const reader: Reader = startReader(file, { config: c.config, catalog: new Catalog(c.config) });
  // closed with serve: the helper (as serve) closes the reader it was given
  const served = await serve({ db: conn(), reader });
  expect((await served.api("/eval/runs")).status).toBe(200);
  await served.close();
  expect(await reader.read("/eval/runs", {}, "").catch((e: ApiError) => e.status)).toBe(503);
  // a worker that dies (here: its database cannot be opened) is a 503 for the dashboard only
  const broken = startReader(join(dir, "missing", "none.db"), { config: c.config, catalog: new Catalog(c.config) });
  cleanup.push(() => broken.close());
  expect(await broken.read("/overview", {}, "").catch((e: ApiError) => e.status)).toBe(503);
  const s = await serve({ db: conn(), reader: broken });
  const r = await s.api("/overview");
  expect(r.status).toBe(503);
  expect(r.headers["content-security-policy"]).toEqual(expect.any(String));
  expect(JSON.parse(r.text).error).toMatch(/reader/);
  expect(await s.gateway()).toBe(200);
  expect((await s.api("/memories/preview?q=deploy")).status).toBe(200); // stays on the main thread
}, 30_000);

test("a worker over its heap cap dies with an out-of-memory exit: the dashboard answers 503, serve keeps serving /v1/*", async () => {
  // the reader's own file: events as a view of 200,000 errors this minute, so GET /errors builds rows past a 16 MB heap, row by row
  const big = fileDb();
  big.db.exec(`drop table events; create view events as with recursive n(i) as (select 1 union all select i + 1 from n where i < 200000)
    select 'ev_' || i as id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 minute') as at, 'error' as kind, 'c' || (i % 50) as code, 'commons' as owner,
      'never' as retry, 'a message ' || i as message, null as conversation_id, null as request_id from n`);
  const { conn } = fileDb();
  const c = await serve({ db: conn() });
  const capped = startReader(big.file, { config: c.config, catalog: new Catalog(c.config) }, 16);
  cleanup.push(() => capped.close());
  const s = await serve({ db: conn(), reader: capped });
  const r = await s.api("/errors?range=1d");
  expect(r.status).toBe(503);
  expect(JSON.parse(r.text).error).toMatch(/memory limit/);
  expect(await s.gateway()).toBe(200);
  expect((await s.api("/eval/runs")).status).toBe(200); // a new worker for the next read
}, 30_000);

test("serve warms the reader at start (Overview 30 d, inbox) while /v1/* answers at once", async () => {
  const { file, conn } = fileDb();
  seed(conn(), SMALL);
  const c = await serve({ db: conn() });
  const real = startReader(file, { config: c.config, catalog: new Catalog(c.config) });
  cleanup.push(() => real.close());
  const asked: string[] = [];
  const reader: Reader = { read: (route, params, query) => (asked.push(`${route}?${query}`), real.read(route, params, query)), close: () => real.close() };
  const s = await serve({ db: conn(), reader });
  expect(asked).toEqual(["/overview?range=30d", "/inbox?"]); // fired by the start, before any dashboard call
  const t0 = performance.now();
  expect(await s.gateway()).toBe(200);
  expect(performance.now() - t0).toBeLessThan(2_000);
  expect((await s.api("/overview?range=30d")).status).toBe(200);
}, 30_000);
