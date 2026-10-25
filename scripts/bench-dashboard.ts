// npm run bench:dashboard [-- --small] [-- --keep <file>]: the §11.1 scale seeded into a temporary database; every list and detail route and Overview timed
// over HTTP as serve answers them, on the reader's worker thread (cold, then p95 of 20 calls); EXPLAIN QUERY PLAN on every list and metric query;
// the request path replayed with and without Overview, inbox and metrics refreshed in a loop. Exit 1 when a query plan reads a body column or misses a
// covering index, or when commons_ms p95 rises by more than 20 ms.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../src/catalog.ts";
import { openDb } from "../src/db.ts";
import { readRoutes } from "../src/dashboard/api.ts";
import { compile, type DashboardDeps } from "../src/dashboard/http.ts";
import { METRICS } from "../src/dashboard/metrics.ts";
import { spentToday } from "../src/dashboard/spend.ts";
import { startCommons } from "../test/helpers/mock-upstream.ts";
import { capture, planViolations } from "../test/helpers/plans.ts";
import { rebuildRequests, type FixtureLine } from "../test/helpers/replay.ts";
import { seed } from "../test/helpers/seed.ts";

const FULL = { requests: 100_000, bigBodies: 10_000, conversations: 5_000, memories: 10_000, audits: 50_000, contextItems: 200_000, events: 100_000 };
const SMALL = { requests: 2_000, bigBodies: 20, conversations: 100, memories: 200, audits: 500, contextItems: 2_000, events: 1_000 };
const small = process.argv.includes("--small");
const CALLS = 20;
const SLOW_CALLS = 3; // a route whose cold call is already over 1 s gets 3 timed calls, not 20 (it is over budget either way)
const ROUNDS = small ? 3 : 10; // replays of the 9-request claude-code fixture per load phase
const LOAD_LIMIT_MS = 20;
const ROUTES = [
  "/overview?range=1d", "/overview?range=7d", "/overview?range=30d", "/inbox", "/conversations", "/conversations?min_cost=0.01", "/conversations/cv_seed_1",
  "/requests/rq_seed_5", "/requests/rq_seed_5/forwarded", "/memories", "/memories?q=memory", "/memories/mem_seed_1", "/memories/preview?q=memory",
  "/reflection/runs", "/reflection/runs/ref_seed_0", "/cost", "/cost?group=model&range=30d", "/models", "/compare/groups/cg_seed_0", "/errors",
  "/annotations", "/eval/runs", "/eval/runs/ev_run_seed", "/settings", "/metrics", "/metrics?range=30d&group=profile",
];
const BODY_ROUTES = (p: string) => p.startsWith("/requests/"); // details that read bodies by design (§11.2)

const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(0.95 * xs.length) - 1] ?? NaN;
const ms = (n: number) => n.toFixed(0);

// --keep <file>: seed into that file once and reuse it on later runs (seeding the full scale takes minutes)
const keep = process.argv.includes("--keep") ? process.argv[process.argv.indexOf("--keep") + 1] : undefined;
const dir = mkdtempSync(join(tmpdir(), "commons-bench-"));
const uiDir = mkdtempSync(join(tmpdir(), "commons-bench-ui-"));
let dbRef: ReturnType<typeof openDb> | undefined;
let cRef: Awaited<ReturnType<typeof startCommons>> | undefined;
let failed = false;
// both temp folders go, crash or not (M7 §9); --keep <file> is outside dir and stays
try {
  const file = keep ?? join(dir, "bench.db");
  const fresh = !existsSync(file);
  const db = openDb(file);
  dbRef = db;
  const scale = small ? SMALL : FULL;
  let t0 = performance.now();
  if (fresh) seed(db, scale);
  const pages = db.prepare("select page_count * page_size as bytes from pragma_page_count(), pragma_page_size()").get() as { bytes: number };
  console.log(`seeded ${scale.requests} requests (${scale.bigBodies} large bodies) in ${((performance.now() - t0) / 1000).toFixed(1)} s; database ${(pages.bytes / 1e9).toFixed(2)} GB`);

  const fixture: FixtureLine[] = readFileSync("fixtures/claude-code-loop.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const c = await startCommons(fixture, {
    db, uiDir,
    memory: { enabled: true, seed: [{ kind: "fact", title: "Deploy target", content: "rsync deploys ./build/ to deploy@host:/srv/site/", project: "sync-tools" }] },
  });
  cRef = c;
  const raw = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((ok, fail) => {
      const req = request({ host: "127.0.0.1", port: c.port, path, agent: false, headers: { host: `127.0.0.1:${c.port}`, ...headers } }, (res) => { // a fresh socket: a long blocking query outlives keep-alive
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString() }));
      });
      req.on("error", fail);
      req.end();
    });
  const cookie = String((await raw(`/_commons/?t=${c.dashboard!.oneTimeToken()}`)).headers["set-cookie"]).split(";")[0]!;
  const api = async (path: string) => {
    const r = await raw(`/_commons/api/v1${path}`, { cookie });
    if (r.status !== 200) throw new Error(`${path}: ${r.status} ${r.text.slice(0, 200)}`);
  };

  const lines = ["| route | cold ms | p95 ms | calls | budget ms | |", "|---|---:|---:|---:|---:|---|"];
  for (const path of ROUTES) {
    process.stderr.write(`${path} … `);
    t0 = performance.now();
    await api(path);
    process.stderr.write(`${ms(performance.now() - t0)} ms
`);
    const cold = performance.now() - t0;
    const times: number[] = [];
    const n = cold > 1000 ? SLOW_CALLS : CALLS;
    for (let i = 0; i < n; i++) {
      t0 = performance.now();
      await api(path);
      times.push(performance.now() - t0);
    }
    const budget = path.startsWith("/overview") ? 300 : 150;
    lines.push(`| \`${path}\` | ${ms(cold)} | ${ms(p95(times))} | ${n} | ${budget} | ${p95(times) > budget || cold > budget ? "**over**" : "ok"} |`);
  }
  console.log(lines.join("\n"));

  // every list and metric query: no body column, requests read through a covering index. The routes run inline here: over HTTP they run on the
  // reader's own connection, whose statements this connection does not see
  const inline = compile(readRoutes({ config: c.config, catalog: new Catalog(c.config), db } as DashboardDeps));
  const sqls = await capture(db, async () => {
    for (const path of ROUTES.filter((p) => !BODY_ROUTES(p))) {
      if (path.startsWith("/memories/preview")) { // on the main thread, as serve runs it
        await api(path);
        continue;
      }
      const [p, qs = ""] = path.split("?");
      const hit = inline.find(({ re }) => re.test(p!))!; // http.ts's matcher: routes without parameters first
      const m = hit.re.exec(p!)!;
      await hit.route.handle(Object.fromEntries(hit.names.map((n, i) => [n, decodeURIComponent(m[i + 1]!)])), new URLSearchParams(qs), undefined);
    }
    for (const f of Object.values(METRICS)) f(db, { from: "2000-01-01", to: "2100-01-01", tz: "UTC" });
    spentToday(db, "UTC");
  });
  const plans = planViolations(db, sqls);
  console.log(`\nquery plans: ${sqls.length} statements, ${plans.reads} reads of requests, ${plans.violations.length} violations`);
  for (const v of plans.violations) console.log(`  ${v}`);
  if (plans.violations.length) failed = true;

  // the request path under dashboard load: the replay harness, then again while Overview (30 d), inbox and metrics (30 d by profile) are refreshed in a loop
  const bodies = rebuildRequests(fixture);
  async function replay(): Promise<{ commons: number[]; wall: number[] }> {
    const since = new Date().toISOString();
    const wall: number[] = [];
    for (let r = 0; r < ROUNDS; r++)
      for (const [i, line] of fixture.entries()) {
        t0 = performance.now();
        await (await fetch(c.base + line.endpoint, { method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" }, body: JSON.stringify(bodies[i]) })).text();
        wall.push(performance.now() - t0);
      }
    const commons = (db.prepare("select m.commons_ms as v from requests r join request_meta m on m.request_id = r.id where r.origin = 'client' and r.at >= ? and m.commons_ms is not null").all(since) as { v: number }[]).map((x) => x.v);
    return { commons, wall };
  }
  const quiet = await replay();
  let loading = true;
  let refreshes = 0;
  const loop = (async () => {
    while (loading)
      for (const path of ["/overview?range=30d", "/inbox", "/metrics?range=30d&group=profile"]) {
        await api(path);
        refreshes++;
      }
  })();
  const loaded = await replay();
  loading = false;
  await loop;
  const rise = p95(loaded.commons) - p95(quiet.commons);
  console.log(
    `\nrequest path, ${quiet.commons.length} requests per phase: commons_ms p95 ${ms(p95(quiet.commons))} unloaded, ${ms(p95(loaded.commons))} with Overview, inbox and metrics refreshed ${refreshes} times (rise ${ms(rise)}, limit ${LOAD_LIMIT_MS}); ` +
      `client wall p95 ${ms(p95(quiet.wall))} → ${ms(p95(loaded.wall))}`,
  );
  if (rise > LOAD_LIMIT_MS) failed = true;

} finally {
  // each step guarded so one failure does not skip the next
  try { await cRef?.close(); } catch (e) { console.error("close commons:", e); }
  try { dbRef?.close(); } catch (e) { console.error("close db:", e); }
  try { rmSync(dir, { recursive: true, force: true }); } catch (e) { console.error("remove", dir, e); }
  try { rmSync(uiDir, { recursive: true, force: true }); } catch (e) { console.error("remove", uiDir, e); }
}
console.log(failed ? "\nFAILED" : "\nok");
process.exitCode = failed ? 1 : 0;
