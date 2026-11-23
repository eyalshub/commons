import { test, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { readRoutes } from "../src/dashboard/api.ts";
import { buildBaseline, writeBaseline } from "../src/baseline.ts";
import { checkSpend, spentToday } from "../src/dashboard/spend.ts";
import { startCommons } from "./helpers/mock-upstream.ts";
import { rebuildRequests, type FixtureLine } from "./helpers/replay.ts";
import { seed } from "./helpers/seed.ts";

const fixture = readFileSync("fixtures/claude-code-loop.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l) as FixtureLine);

const HEADERS = { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" };
/** The first `n` fixture requests through the gateway. */
async function replay(base: string, n: number): Promise<void> {
  const bodies = rebuildRequests(fixture);
  for (let i = 0; i < n; i++) await (await fetch(base + fixture[i]!.endpoint, { method: "POST", headers: HEADERS, body: JSON.stringify(bodies[i]) })).text();
}

type Res = { status: number; headers: Record<string, string | string[] | undefined>; text: string };
/** A raw request: fetch would normalise "../" and refuses a custom Host. */
function call(port: number, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((ok, fail) => {
    const req = request({ host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: { host: `127.0.0.1:${port}`, ...opts.headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on("error", fail);
    req.end(opts.body);
  });
}

function uiDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "commons-ui-"));
  mkdirSync(join(dir, "pages"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>commons</title>");
  writeFileSync(join(dir, "app.js"), "export {};");
  return dir;
}

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});
async function start() {
  const c = await startCommons(fixture, { uiDir: uiDir() });
  open.push(c);
  return c;
}
/** The cookie a one-time token buys. */
async function login(c: Awaited<ReturnType<typeof start>>): Promise<string> {
  const r = await call(c.port, `/_commons/?t=${c.dashboard!.oneTimeToken()}`);
  expect(r.status).toBe(303);
  return String(r.headers["set-cookie"]).split(";")[0]!;
}

/** Row counts of every table; dashboard.* events are the API's own timing, not state. */
function counts(db: DatabaseSync): Record<string, number> {
  const tables = (db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like 'memories_fts%'").all() as { name: string }[]).map((t) => t.name);
  return Object.fromEntries(tables.map((t) => [t, (db.prepare(`select count(*) as n from ${t}${t === "events" ? " where kind not like 'dashboard.%'" : ""}`).get() as { n: number }).n]));
}

test("Host other than 127.0.0.1:<port> or localhost:<port> → 403 (DNS rebinding)", async () => {
  const c = await start();
  const cookie = await login(c);
  for (const host of ["evil.example:" + c.port, `127.0.0.1:${c.port + 1}`, "127.0.0.1", `[::1]:${c.port}`]) {
    expect((await call(c.port, "/_commons/", { headers: { host } })).status).toBe(403);
    expect((await call(c.port, "/_commons/api/v1/overview", { headers: { host, cookie } })).status).toBe(403);
  }
  expect((await call(c.port, "/_commons/", { headers: { host: `localhost:${c.port}` } })).status).toBe(200);
  expect((await call(c.port, "/_commons/")).status).toBe(200);
});

test("no cookie → 401; one-time token sets the cookie once, a second use fails", async () => {
  const c = await start();
  expect((await call(c.port, "/_commons/api/v1/overview")).status).toBe(401);
  expect((await call(c.port, "/_commons/api/v1/overview", { headers: { cookie: "commons_session=made-up" } })).status).toBe(401);
  const token = c.dashboard!.oneTimeToken();
  const first = await call(c.port, `/_commons/?t=${token}`);
  expect(first.status).toBe(303);
  expect(first.headers.location).toBe("/_commons/");
  const setCookie = String(first.headers["set-cookie"]);
  expect(setCookie).toMatch(/^commons_session=[\w-]+; HttpOnly; SameSite=Strict; Path=\/_commons$/);
  const second = await call(c.port, `/_commons/?t=${token}`);
  expect(second.status).toBe(401);
  expect(second.headers["set-cookie"]).toBeUndefined();
  // the session works; an unknown route behind it is a 404, not a 401
  expect((await call(c.port, "/_commons/api/v1/nothing-here", { headers: { cookie: setCookie.split(";")[0]! } })).status).toBe(404);
  // a used token was replaced in data_dir/dashboard.token by the next one, which works once
  const next = readFileSync(join(c.config.data_dir, "dashboard.token"), "utf8");
  expect(next).not.toBe(token);
  expect((await call(c.port, `/_commons/?t=${next}`)).status).toBe(303);
  // minting a token retires the previous one
  const a = c.dashboard!.oneTimeToken();
  c.dashboard!.oneTimeToken();
  expect((await call(c.port, `/_commons/?t=${a}`)).status).toBe(401);
});

test("POST without application/json or with another Origin → 403; GET routes never change the db (row counts before and after)", async () => {
  const c = await start();
  await replay(c.base, 3);
  const cookie = await login(c);
  const origin = `http://127.0.0.1:${c.port}`;
  const post = (headers: Record<string, string>) => call(c.port, "/_commons/api/v1/annotations", { method: "POST", headers: { cookie, ...headers }, body: "{}" });
  expect((await post({ origin })).status).toBe(403); // no content type
  expect((await post({ origin, "content-type": "text/plain" })).status).toBe(403);
  expect((await post({ origin, "content-type": "application/x-www-form-urlencoded" })).status).toBe(403);
  expect((await post({ "content-type": "application/json" })).status).toBe(403); // no Origin
  expect((await post({ "content-type": "application/json", origin: "http://evil.example" })).status).toBe(403);
  expect((await post({ "content-type": "application/json", origin: `http://localhost:${c.port}` })).status).toBe(403); // Host was 127.0.0.1
  expect((await post({ "content-type": "application/json", origin })).status).toBe(400); // passes the checks; the route itself validates the empty body
  seed(c.db, { requests: 200, bigBodies: 1, conversations: 20, memories: 30, audits: 60, contextItems: 100, events: 50 });
  const before = counts(c.db);
  const ids: Record<string, string> = {
    "/conversations/:id": "cv_seed_1", "/requests/:id": "rq_seed_5", "/requests/:id/forwarded": "rq_seed_5", "/memories/:id": "mem_seed_1", "/reflection/runs/:id": "ref_seed_0",
    "/compare/groups/:id": "cg_seed_0", "/eval/runs/:id": "ev_run_seed", "/baselines/:name": withBaseline(c),
  };
  const gets = readRoutes({} as never).filter((r) => r.method === "GET");
  expect(gets.length).toBeGreaterThan(15);
  for (const r of gets) {
    const query = r.path === "/memories/preview" ? "?q=deploy" : ""; // keyword search: no embedder configured, so no own call is recorded
    const res = await call(c.port, `/_commons/api/v1${r.path.replace(/:id|:name/, ids[r.path] ?? "")}${query}`, { headers: { cookie } });
    expect(res.status, r.path).toBe(200);
  }
  for (const p of ["/_commons/", "/_commons/app.js", "/_commons/missing.js", "/_commons"]) await call(c.port, p, { headers: { cookie } });
  expect(counts(c.db)).toEqual(before);
});

test("every response carries the CSP, nosniff, no-referrer; API responses no-store", async () => {
  const c = await start();
  const cookie = await login(c);
  const responses = [
    await call(c.port, "/_commons/"),
    await call(c.port, "/_commons/app.js"),
    await call(c.port, "/_commons/missing.js"),
    await call(c.port, "/_commons"),
    await call(c.port, "/_commons/?t=wrong"),
    await call(c.port, "/_commons/", { headers: { host: "evil.example" } }),
    await call(c.port, "/_commons/api/v1/overview"),
    await call(c.port, "/_commons/api/v1/nothing", { headers: { cookie } }),
    await call(c.port, "/_commons/api/v1/conversations/%E0%A4%A", { headers: { cookie } }), // a malformed escape: 400, not a bare 500
  ];
  for (const r of responses) {
    expect(r.headers["content-security-policy"]).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["referrer-policy"]).toBe("no-referrer");
  }
  for (const r of responses.slice(-3)) expect(r.headers["cache-control"]).toBe("no-store");
  expect(responses.at(-1)!.status).toBe(400);
  expect(JSON.parse(responses.at(-1)!.text)).toEqual({ error: "the path is not valid percent-encoding" });
  expect(responses[1]!.headers["content-type"]).toBe("text/javascript; charset=utf-8");
});

test("static: ../ escape refused; unknown file 404; files revalidated (no-cache)", async () => {
  const c = await start();
  for (const p of ["/_commons/../package.json", "/_commons/..%2f..%2fpackage.json", "/_commons/%2e%2e/%2e%2e/package.json", "/_commons/..%5c..%5cpackage.json"]) {
    const r = await call(c.port, p);
    // A backslash separates paths on Windows only; on Linux (the agent sandbox) "..\..\package.json" is a missing file name.
    const refused = p.includes("%5c") && process.platform !== "win32" ? [403, 404] : [403];
    expect(refused, p).toContain(r.status);
    expect(r.text).not.toContain("vitest");
  }
  expect((await call(c.port, "/_commons/nope.js")).status).toBe(404);
  expect((await call(c.port, "/_commons/pages")).status).toBe(404); // a directory: no listing
  expect((await call(c.port, "/_commons/pages/")).status).toBe(404);
  const index = await call(c.port, "/_commons/index.html");
  expect(index.text).toContain("<title>commons</title>");
  expect(index.headers["cache-control"]).toBe("no-cache"); // an updated ui/ is never run from a stale cache
});

test("spend cap: an action over $1 spent today is refused with the amount; the day follows config.timezone", async () => {
  const c = await start();
  const insert = c.db.prepare(
    `insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream,
       usage_input, usage_output, cache_read, cache_write, cost_usd, duration_ms) values (?, ?, ?, ?, 'messages', 'commons', ?, ?, ?, 'anthropic', 0, ?, 0, 0, 0, ?, 1)`,
  );
  const meta = c.db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values (?, ?, 1, 'anthropic')");
  const conv = c.db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values (?, 'k', 'test', '2026-10-22T00:00:00Z', '2026-10-22T00:00:00Z')");
  for (const id of ["cv_x", "cv_dashboard"]) conv.run(id);
  const row = (id: string, cid: string, at: string, purpose: string | null, model: string, input: number, cost: number | null) => {
    insert.run(id, cid, Number(id.slice(2)), at, purpose, model, model, input, cost);
    meta.run(id, c.run.id);
  };
  // 20:30Z is Oct 22 in UTC and 23:30 Oct 22 in Jerusalem (yesterday there at 22:30Z, when it is already Oct 23 01:30)
  row("rq1", "cv_x", "2026-10-22T20:30:00Z", "dashboard.compare", "claude-sonnet-4-5", 10, 1.2); // reported $1.2
  // priced from the run snapshot: 100,000 input × $1/M (claude-haiku-4-5) = $0.1; local 01:00 Oct 23
  row("rq2", "cv_dashboard", "2026-10-22T22:00:00Z", "embedding", "claude-haiku-4-5", 100_000, null);
  row("rq3", "cv_x", "2026-10-22T22:10:00Z", "reflection", "claude-haiku-4-5", 100_000, 5); // not a dashboard action
  row("rq4", "cv_x", "2026-10-22T22:15:00Z", "dashboard.eval", "unpriced-model", 100_000, null); // unknown cost adds nothing
  const now = new Date("2026-10-22T22:30:00Z");
  expect(spentToday(c.db, "UTC", now)).toBeCloseTo(1.3, 10);
  expect(spentToday(c.db, "Asia/Jerusalem", now)).toBeCloseTo(0.1, 10);
  expect(checkSpend(c.db, c.config, 0.01, now)).toEqual({ ok: false, spent: expect.closeTo(1.3, 10), cap: 1 });
  const jerusalem = { ...c.config, timezone: "Asia/Jerusalem" };
  expect(checkSpend(c.db, jerusalem, 0.5, now)).toEqual({ ok: true });
  expect(checkSpend(c.db, jerusalem, 0.95, now)).toEqual({ ok: false, spent: expect.closeTo(0.1, 10), cap: 1 }); // 0.1 + 0.95 > 1
  expect(checkSpend(c.db, { ...jerusalem, dashboard: { ...c.config.dashboard, daily_spend_cap_usd: 2 } }, 0.95, now)).toEqual({ ok: true });
});

test("the model API paths are unaffected by the dashboard mount (a /v1/messages request is served as before)", async () => {
  const c = await start();
  const body = JSON.stringify(rebuildRequests(fixture)[0]);
  const res = await fetch(c.base + fixture[0]!.endpoint, { method: "POST", headers: HEADERS, body });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-security-policy")).toBeNull(); // the gateway's headers are its own
  await res.text();
  expect(c.mock.calls).toHaveLength(1);
  expect(c.mock.calls[0]!.raw).toBe(body);
  expect((await fetch(`${c.base}/health`)).status).toBe(200);
  expect((await fetch(`${c.base}/_commonsx`)).status).toBe(404); // not under /_commons/: the gateway's 404
  expect((c.db.prepare("select count(*) as n from requests").get() as { n: number }).n).toBe(1);
});

/** One baseline file in a fresh measure.baselines_dir of this server (the config object is the routes' own); returns its name. */
function withBaseline(c: { db: DatabaseSync; config: { measure: { baselines_dir: string } } }): string {
  const dir = mkdtempSync(join(tmpdir(), "commons-baselines-"));
  c.config.measure.baselines_dir = dir;
  const path = writeBaseline(dir, buildBaseline(c.db, { from: "2026-01-01", to: "2026-12-31", tz: "UTC" }, "one", { now: new Date("2026-11-17T10:00:00Z") }));
  return path.split(/[\\/]/).pop()!;
}
