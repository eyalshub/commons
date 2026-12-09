#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { type Baseline, buildBaseline, diffBaselines, renderDiff, writeBaseline } from "./baseline.ts";
import { candidates, reviewCandidates, reviewEstimate, reviewInput } from "./benchmark.ts";
import { Catalog, type Format } from "./catalog.ts";
import { Discovery } from "./discovery.ts";
import { baselineModel, snapshotRoutingPrices } from "./dashboard/routing.ts";
import { type CompareSource, renderCompareTable, runCompare } from "./compare.ts";
import { type Config, defaultConfigText, loadConfig } from "./config.ts";
import { requestEmbedOf, type ContextDeps } from "./context.ts";
import { createDashboard } from "./dashboard/http.ts";
import { startReader, warmUp } from "./dashboard/reader.ts";
import type { Range } from "./dashboard/metrics.ts";
import { rangeWindow } from "./dashboard/queries.ts";
import { DASHBOARD_PURPOSE } from "./dashboard/spend.ts";
import { benchmarkEstimate, retrievalEval, runEval } from "./eval.ts";
import { runJudge } from "./judge.ts";
import { type PriceOverride, priceRequests, renderCostTable } from "./cost.ts";
import { openDb } from "./db.ts";
import { eventSink, type EventSink } from "./events.ts";
import { COMMONS_CONVERSATION, complete, embed, type OwnCallDeps } from "./llm.ts";
import type { ReflectionRun } from "./memory/reflect.ts";
import { makeJudge, saveMemory, writeDecision, type DecisionRecord, type Judge } from "./memory/save.ts";
import { searchMemories } from "./memory/search.ts";
import { type MemoryKind, type MemoryRow, type MemoryState, MemoryStore, UNASSIGNED } from "./memory/store.ts";
import { maintain, reflectNow, reflectQuiet, startWorker, type WorkerDeps } from "./memory/worker.ts";
import { ownSecrets } from "./profiles.ts";
import { RecordStore, type TypedError } from "./record.ts";
import { startRun } from "./runs.ts";
import { Cooldowns } from "./fallback.ts";
import { backupDb } from "./backup.ts";
import { createServer, type ServerDeps } from "./server.ts";
import { createTools } from "./tools/server.ts";
import { execFileRunner } from "./tools/reach/reach.ts";
import { openCookbook } from "./tools/cookbook/cookbook.ts";
import { todayIn } from "./time.ts";
import { TurnTracker } from "./turns.ts";

/** The corpus, or the Error that says why not: serve still starts, and the tools answer 503 (chef §5.3). */
const tryOpenCookbook = (db: string, maxChars: number) => {
  try {
    return openCookbook(db, maxChars);
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
};

const USAGE = `usage: commons init | serve [--config path] | dashboard [--config path] | cost [<conversation> | --last] [--input N --output N --cache-read N --cache-write N] | check
       commons memory list [--project P | --global | --unassigned] [--state active|scheduled|superseded] | show <id> | search <query> [--project P]
       commons memory add --kind fact|preference|procedure|contact --title T --content C (--project P | --global) [--from YYYY-MM-DD]
       commons memory delete <id> | restore <id> | move <id> (--project P | --global)
       commons reflect [--now <conversation>]
       commons compare --models a,b[,c…] (--request <id> | --prompt-file <path>) [--max-tokens N] [--config path]
       commons eval (--status open|resolved|wont_fix | --ids a,b[,c…]) [--config path]
       commons eval --label benchmark [--models a,b] [--yes] [--config path]
       commons eval-retrieval [--set path] [--config path]
       commons baseline --range 7d|30d|<from>..<to> --label <name> [--benchmark <eval run id>] [--tz <zone>] [--config path] | baseline diff <a> <b>
       commons benchmark suggest [--range 7d|30d|<from>..<to>] [--top 20] [--tz <zone>] [--config path] [--review [--model name] [--yes]]
       commons judge --model <name> [--sample 20%] [--since 7d] [--max-usd 0.50] [--config path]`;

function parse() {
  try {
    return parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: "commons.yaml" },
    last: { type: "boolean", default: false },
    input: { type: "string" },
    output: { type: "string" },
    "cache-read": { type: "string" },
      "cache-write": { type: "string" },
      project: { type: "string" },
      global: { type: "boolean", default: false },
      unassigned: { type: "boolean", default: false },
      state: { type: "string" },
      kind: { type: "string" },
      title: { type: "string" },
      content: { type: "string" },
      from: { type: "string" },
      now: { type: "string" },
      models: { type: "string" },
      request: { type: "string" },
      "prompt-file": { type: "string" },
      "max-tokens": { type: "string" },
      status: { type: "string" },
      ids: { type: "string" },
      set: { type: "string" },
      range: { type: "string" },
      top: { type: "string" },
      review: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      benchmark: { type: "string" },
      label: { type: "string" },
      tz: { type: "string" },
      sample: { type: "string" },
      since: { type: "string" },
      model: { type: "string" },
      "max-usd": { type: "string" },
    },
  });
  } catch {
    return fail(USAGE, 2); // unknown flag, --help, a flag without its value
  }
}
const { values: flags, positionals } = parse();
const [command, arg] = positionals;

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

function load(opts?: { allowMissingKeys: boolean }): Config {
  try {
    return loadConfig(flags.config, process.env, opts);
  } catch (e) {
    return fail((e as Error).message);
  }
}

/** Every "today" the engine uses: the date in config.timezone (M6 §9.1). */
const today = (config: Config) => () => todayIn(config.timezone);

/** data_dir resolved against cwd; returns the db path and the store's options (nothing is created here). */
function storage(config: Config) {
  const dataDir = resolve(config.data_dir);
  const trajectoriesDir = join(dataDir, "trajectories");
  return { dbPath: join(dataDir, "commons.db"), opts: { trajectoriesDir, storeBodies: config.trajectory.store_bodies, maskSecrets: config.trajectory.mask_secrets, ownSecrets: ownSecrets(config) } };
}

/** Opens the database, records this process's engine run (serve, or the cli command with its subcommand for memory), and the store and event sink under it. */
function openRun(config: Config, dbPath: string, opts: ReturnType<typeof storage>["opts"]) {
  const db = openDb(dbPath);
  const run = command === "serve" ? startRun(db, config, "serve", null) : startRun(db, config, "cli", command === "memory" ? `memory ${arg}` : command!);
  const store = new RecordStore(db, { ...opts, runId: run.id });
  return { db, store, runId: run.id, sink: eventSink(db, run.id, (t) => store.mask(t)) };
}

/** A stderr JSON line for any log line; a TypedError is also an event. */
const lineLog = (sink: EventSink) => (e: unknown) => {
  const t = e as Partial<TypedError>;
  if (typeof t?.code === "string" && typeof t.owner === "string") sink.log(e as TypedError);
  else console.error(JSON.stringify(e));
};

function init(): void {
  try {
    writeFileSync("commons.yaml", defaultConfigText(process.env), { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") fail("commons.yaml already exists; delete it first to start over");
    throw e;
  }
  console.log("wrote commons.yaml (providers whose key is not in the environment are commented out)\nnext: commons serve");
}

function serve(): void {
  const config = load(); // exits 1 naming the missing variable before anything is opened or bound
  const keyless = config.memory.enabled && reflectionKeyMissing(config);
  if (keyless) fail(keyless);
  const { dbPath, opts } = storage(config);
  mkdirSync(opts.trajectoriesDir, { recursive: true });
  const { db, store, runId, sink } = openRun(config, dbPath, opts);
  // the cached lists now, a fetch only after listen: discovery never holds the port or a request (M6.5 §4)
  const discovery = new Discovery(config, { event: sink.event });
  discovery.load();
  const catalog = new Catalog(config, discovery);
  const log = sink.log;
  // M11 §7a.1: the baseline's and the classifier's prices in this run's snapshot, so routing savings stay snapshot-priced
  if (config.routing.smart && !snapshotRoutingPrices(db, runId, config, catalog))
    sink.event({ kind: "route", code: "route.baseline_unpriced", owner: "commons", message: `routing baseline ${baselineModel(config, catalog) ?? "(none)"} has no price; savings read n/a` }); // an event, not stderr: serve's start output stays one line
  // each request-path embedding is recorded in the conversation it served (context passes the id); cv_commons only without one
  const own = { catalog, store, conversationId: COMMONS_CONVERSATION, log };
  const embedding = config.memory.embedding;
  const context = {
    db, store: new MemoryStore(db, (t: string) => store.mask(t), undefined, today(config)), limit: config.memory.inject_limit, budgetBytes: config.memory.inject_budget_bytes, timeoutMs: 1800, log,
    embedOf: embedding ? requestEmbedOf(own, embedding) : null,
    today: today(config), timezone: config.timezone,
  };
  const worker = config.memory.enabled ? workerDeps(config, store, sink, runId) : undefined;
  // the dashboard's reflection, judge and embedding calls carry the "dashboard." purpose prefix, so the daily spend cap counts them
  const dashboardWorker = config.memory.enabled ? workerDeps(config, store, sink, runId, DASHBOARD_PURPOSE) : undefined;
  let handle: ReturnType<typeof startWorker> | undefined; // set once the worker starts, inside listen
  const deps: ServerDeps = {
    config, catalog, store, turns: new TurnTracker(store), context, log, event: sink.event, runId, cooldowns: new Cooldowns(),
    worker: { request: (id) => handle?.request(id) ?? false }, // the SessionEnd hook (M7 §10); false before the worker runs or with memory off
    // one line per completed request so traffic is visible without `cost`; never a body or a header
    onRequest: (status, rec) => console.log(`${status} ${rec.servedModel} ${rec.usage.input ?? "-"}|${rec.usage.cache_read ?? "-"}|${rec.usage.output ?? "-"} tokens ${rec.durationMs} ms`),
  };
  // /tools (M7.5 §6, chef §5.3): only when opted in, so an install that never asked runs no program and opens no file on a request
  const cookbook = config.tools.cookbook.enabled ? tryOpenCookbook(config.tools.cookbook.db, config.tools.cookbook.max_chars) : undefined;
  if (config.tools.reach.enabled || cookbook) deps.tools = createTools({ config, event: sink.event, run: execFileRunner(config.tools.reach.command), ...(cookbook ? { cookbook } : {}) });
  const server = createServer(deps);
  server.on("error", (e: NodeJS.ErrnoException) => fail(e.code === "EADDRINUSE" ? `port ${config.port} is in use` : e.message));
  // dashboard GETs read on a worker thread with their own connection: a slow one never holds a model call (§4)
  const reader = startReader(dbPath, { config, catalog });
  server.on("close", () => {
    discovery.stop();
    void reader.close();
  });
  warmUp(reader);
  server.listen(config.port, "127.0.0.1", () => { // loopback only: the provider keys sit behind this port
    if (worker) handle = startWorker(worker);
    discovery.start();
    // M10.5 §4.2: today's backup at start, then an hourly check (a no-op once today's copy exists); a failure never stops serve
    const { dir: backupDir, keep } = config.backup ?? { dir: null, keep: 7 };
    if (backupDir) {
      const backupOnce = () =>
        backupDb(db, backupDir, keep, todayIn(config.timezone)).then(
          (path) => path && console.log(`backup ${path}`),
          (e: unknown) => log({ code: "backup.failed", owner: "commons", retry: "unknown", message: e instanceof Error ? e.message : String(e) }),
        );
      void backupOnce();
      setInterval(backupOnce, 3_600_000).unref();
    }
    const port = (server.address() as AddressInfo).port;
    // the dashboard lives on this listener only (§10.1); its Host check needs the bound port
    deps.dashboard = createDashboard({
      config, catalog, db, store, memory: context.store, event: sink.event, port, runId, reader, ...(dashboardWorker ? { worker: dashboardWorker } : {}),
      uiDir: fileURLToPath(new URL("../ui", import.meta.url)),
    });
    console.log(
      `commons listening on http://localhost:${port}\n` +
        `point your agent at it:\n  ANTHROPIC_BASE_URL=http://localhost:${port}\n  OPENAI_BASE_URL=http://localhost:${port}/v1\n` +
        `name the project once per repository, in .claude/settings.json:\n  { "env": { "ANTHROPIC_CUSTOM_HEADERS": "x-commons-project: <name>" } }\n` +
        `dashboard (a one-time link; commons dashboard prints a fresh one):\n  ${dashboardUrl(port, deps.dashboard.oneTimeToken())}`,
    );
    void deps.tools?.probe().then(console.log); // one offline `agent-reach doctor` and the cookbook counts, or NOT found
  });
}

const dashboardUrl = (port: number, token: string) => `http://127.0.0.1:${port}/_commons/?t=${token}`;

/** `commons dashboard`: a fresh one-time link for the running serve, from the token file it keeps in data_dir (§10.2). */
function dashboard(): void {
  if (arg !== undefined) return fail(USAGE, 2);
  const config = load({ allowMissingKeys: true });
  let token = "";
  try {
    token = readFileSync(join(resolve(config.data_dir), "dashboard.token"), "utf8").trim();
  } catch {
    // no file: serve has never run with this data_dir
  }
  if (!token) return fail("no dashboard token: start commons serve first");
  console.log(dashboardUrl(config.port, token));
}

function cost(): void {
  const config = load({ allowMissingKeys: true }); // a report needs the prices, not the credentials
  const { dbPath, opts } = storage(config);
  if (!existsSync(dbPath)) fail(`no recordings yet at ${dbPath}`);
  try {
    // inside the try: a locked database is one line, not a stack
    const { store } = openRun(config, dbPath, opts);
    // by the latest client request: reflection's own calls are recorded on the conversation and move last_at
    const id = arg ?? (store.db.prepare("select conversation_id as id from requests where origin = 'client' order by at desc limit 1").get() as { id: string } | undefined)?.id;
    if (!id) fail(flags.last || !arg ? `no conversations recorded in ${dbPath}` : USAGE);
    if (!store.conversation(id)) fail(`no conversation ${id} in ${dbPath}`);
    const given: [keyof PriceOverride, string, string | undefined][] = [["in", "input", flags.input], ["out", "output", flags.output], ["cache_read", "cache-read", flags["cache-read"]], ["cache_write", "cache-write", flags["cache-write"]]];
    const override: PriceOverride = {};
    for (const [k, flag, v] of given) {
      if (v === undefined) continue;
      if (Number.isNaN(Number(v))) fail(`--${flag}: ${v} is not a number`);
      override[k] = Number(v);
    }
    // no discovered source: a row without a run snapshot is priced from the yaml only, never at today's live list (M6.5)
    process.stdout.write(renderCostTable(priceRequests(store.pricedRows(id), new Catalog(config), Object.keys(override).length ? override : undefined)));
  } catch (e) {
    fail((e as Error).message);
  }
}

function check(): void {
  const script = fileURLToPath(new URL("../scripts/check-no-private-material.mjs", import.meta.url));
  process.exit(spawnSync(process.execPath, [script, process.cwd()], { stdio: "inherit" }).status ?? 1);
}

const KINDS = ["fact", "preference", "procedure", "contact"];
const STATES = ["active", "scheduled", "superseded"];

const line = (r: MemoryRow) => `${r.id}  ${r.state}  ${r.kind}  ${r.project ?? "global"}  ${r.valid_from}  ${r.title}: ${r.content.length > 80 ? `${r.content.slice(0, 80)}…` : r.content}`;

/** --project P or --global, exactly one; usage otherwise. */
function target(): string | null {
  if (!!flags.project === flags.global) return fail(USAGE, 2);
  if (flags.project === UNASSIGNED) return fail(`--project: ${UNASSIGNED} is reserved for memories with no project yet`);
  return flags.project ?? null;
}

/** The own-call deps, an embedOf only when the embedding provider has its key, and a judge only when the judge model's provider has one. */
function ownCalls(config: Config, store: RecordStore, sink: EventSink, conversationId = COMMONS_CONVERSATION, reflectionRunId?: string, purposePrefix?: string) {
  const catalog = new Catalog(config);
  const own: OwnCallDeps = { catalog, store, conversationId, log: sink.log, ...(reflectionRunId ? { reflectionRunId } : {}), ...(purposePrefix ? { purposePrefix } : {}) };
  const e = config.memory.embedding;
  const embedOf = e && config.providers[e.provider]?.key ? (text: string) => embed(own, { ...e, text, timeoutMs: 5000 }) : null;
  const judgeProvider = config.models.find((m) => m.name === config.memory.judge_model)?.provider;
  const silent: Judge = async () => null;
  const judge = judgeProvider && config.providers[judgeProvider]?.key ? makeJudge(own, config.memory.judge_model, today(config)) : silent;
  return { own, embedOf, judge };
}

/**
 * The reflection worker's deps for `serve`, `reflect` and `eval`: every own call bound to the conversation it serves (maintenance's to cv_commons),
 * its purpose prefixed with `purposePrefix` when given (the dashboard's); log lines to stderr as JSON, errors and maintenance also as events.
 */
function workerDeps(config: Config, records: RecordStore, sink: EventSink, runId: string, purposePrefix?: string): WorkerDeps {
  const { db } = records;
  const log = lineLog(sink);
  const store = new MemoryStore(db, (t) => records.mask(t), undefined, today(config));
  const onDecision = (d: DecisionRecord) => writeDecision(db, runId, d);
  const save = (conversationId: string, reflectionRunId?: string) => {
    const { embedOf, judge } = ownCalls(config, records, sink, conversationId, reflectionRunId, purposePrefix);
    return { embedOf, judge, today: today(config), log, onDecision };
  };
  return {
    reflect: {
      db,
      ask: (conversationId, system, user, runId) =>
        complete(ownCalls(config, records, sink, conversationId, runId, purposePrefix).own, { model: config.memory.reflection_model, system, user, maxTokens: 2048, purpose: "reflection", timeoutMs: 60_000 }),
      saveDeps: (conversationId, runId) => ({ store, ...save(conversationId, runId), source: "reflection", reflectionRunId: runId }),
      model: config.memory.reflection_model,
      maxMemories: config.memory.max_memories_per_pass,
      today: today(config),
      now: () => new Date().toISOString(),
      mask: (t) => records.mask(t),
      failuresDir: join(resolve(config.data_dir), "reflection-failures"),
      log,
      withheldTools: config.memory.withheld_tools,
      event: sink.event,
    },
    save: save(COMMONS_CONVERSATION),
    quietMinutes: config.memory.quiet_minutes,
    skipProjects: config.memory.skip_projects,
    log,
    event: sink.event,
  };
}

/** A provider needs a key, unless it is a local server (kind openai with a url and no key in the YAML); null when it may be called, else the name to set ($VAR as written, or providers.<p>.key). */
function keyMissing(config: Config, providerName: string): string | null {
  const p = config.providers[providerName];
  if (p?.key) return null;
  const raw = parseYaml(readFileSync(flags.config, "utf8")) as { providers?: Record<string, { key?: unknown }> } | null;
  const written = raw?.providers?.[providerName]?.key;
  if (written === undefined && p?.kind === "openai" && p.url) return null;
  return /\$[A-Za-z_]\w*/.exec(String(written ?? ""))?.[0] ?? `providers.${providerName}.key`;
}

function reflectionKeyMissing(config: Config): string | null {
  const model = config.memory.reflection_model;
  const missing = keyMissing(config, config.models.find((m) => m.name === model)!.provider);
  return missing && `memory.reflection_model ${model}: ${missing} is not set`;
}

const runLine = (r: ReflectionRun) =>
  `${r.conversation_id}  turns ${r.from_turn}-${r.to_turn}  returned ${r.memories_returned}  saved ${r.saved}  unchanged ${r.unchanged}  failed ${r.failed}  ${r.failure ? `failure ${r.failure}` : "ok"}`;

/** `commons reflect`: maintenance, then every quiet conversation once; `--now <id>`: that one (un-parked, quiet ignored), then maintenance. */
async function reflect(): Promise<void> {
  if (arg !== undefined) return fail(USAGE, 2);
  const config = load({ allowMissingKeys: true }); // only the reflection model's key is required; a missing judge or embedding key means silent / none
  if (!config.memory.enabled) return fail("memory is disabled in commons.yaml");
  const keyless = reflectionKeyMissing(config);
  if (keyless) return fail(keyless);
  const { dbPath, opts } = storage(config);
  if (!existsSync(dbPath)) return fail(`no conversations recorded in ${dbPath}`);
  try {
    const { db, store: records, runId, sink } = openRun(config, dbPath, opts); // inside the try: a locked database is one line, not a stack
    const deps = workerDeps(config, records, sink, runId);
    const maintenance = async () => {
      const m = await maintain(db, deps.save, deps.reflect.today(), deps.log, deps.event);
      sink.event({ kind: "maintenance", code: "maintenance.done", json: m });
      console.log(`promoted ${m.promoted}  from schedule ${m.savedFromSchedule}  expired ${m.expired}  failed ${m.failed}`);
    };
    if (flags.now !== undefined) {
      const run = await reflectNow(deps, flags.now);
      console.log(run ? runLine(run) : "nothing to reflect");
      return await maintenance();
    }
    await maintenance();
    let ran = 0;
    for await (const run of reflectQuiet(deps)) {
      ran++;
      console.log(runLine(run));
    }
    if (!ran) console.log("nothing to reflect");
    for (const { id } of db.prepare("select id from conversations where last_failure = 'save' order by id").all() as { id: string }[]) console.log(`parked ${id}  last_failure save`);
  } catch (e) {
    fail((e as Error).message);
  }
}

async function memory(): Promise<void> {
  const sub = arg;
  const id = positionals[2];
  if (!sub || !["list", "show", "search", "add", "delete", "restore", "move"].includes(sub)) return fail(USAGE, 2);
  if (["show", "search", "delete", "restore", "move"].includes(sub) && !id) return fail(USAGE, 2);
  const config = load({ allowMissingKeys: true }); // only `add` and `search` may call a provider, and only with its key
  const { dbPath, opts } = storage(config);
  if (sub === "add") mkdirSync(opts.trajectoriesDir, { recursive: true });
  else if (!existsSync(dbPath)) return fail(`no memories yet at ${dbPath}`);
  const must = (store: MemoryStore, memoryId: string) => store.get(memoryId) ?? fail(`memory ${memoryId} not found`);
  const print = (rows: MemoryRow[]) => rows.forEach((r) => console.log(line(r)));
  try {
    const { store: records, runId, sink } = openRun(config, dbPath, opts); // inside the try: a locked database is one line, not a stack
    const store = new MemoryStore(records.db, (t) => records.mask(t), undefined, today(config));
    switch (sub) {
      case "list": {
        if ([!!flags.project, flags.global, flags.unassigned].filter(Boolean).length > 1) return fail(USAGE, 2);
        if (flags.state && !STATES.includes(flags.state)) return fail(`--state: ${flags.state} is not one of ${STATES.join(", ")}`);
        const project = flags.project ?? (flags.global ? null : undefined);
        return print(store.list({ project, unassigned: flags.unassigned, state: flags.state as MemoryState | undefined }));
      }
      case "show": {
        const row = must(store, id!);
        for (const [k, v] of Object.entries(row)) console.log(`${k}: ${k === "embedding" ? (v ? `${(v as Float32Array).length} dims` : "null") : v ?? "null"}`);
        console.log("audit:");
        for (const a of store.audit(row.id)) console.log(`${a.at}  ${a.action}${a.reason ? `  ${a.reason}` : ""}`);
        return;
      }
      case "search":
        return print(await searchMemories(store, ownCalls(config, records, sink).embedOf, { query: id!, project: flags.project ?? null }));
      case "add": {
        const project = target();
        const { kind, title, content, from } = flags;
        if (!kind || !title || !content) return fail(USAGE, 2);
        if (!KINDS.includes(kind)) return fail(`--kind: ${kind} is not one of ${KINDS.join(", ")}`);
        if (from !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(from) || Number.isNaN(Date.parse(from)) || new Date(from).toISOString().slice(0, 10) !== from)) return fail(`--from: ${from} is not a YYYY-MM-DD date`);
        const d = await saveMemory(
          { store, ...ownCalls(config, records, sink), today: today(config), log: () => {}, source: "cli", onDecision: (d) => writeDecision(records.db, runId, d) },
          { kind: kind as MemoryKind, title, content, project, ...(from ? { valid_from: from } : {}) },
        );
        return console.log(`${d.outcome} ${d.memoryId}  judge: ${d.judge}`);
      }
      case "delete":
        must(store, id!);
        return console.log(`deleted ${store.remove(id!, "cli", "cli").join(" ")}`);
      case "restore":
        // a row still here is a superseded value to swap back; a missing one is a delete to undo
        if (store.get(id!)) return console.log(`restored ${store.restore(id!, "cli").id}`);
        return console.log(`undeleted ${store.undelete(id!, "cli").map((r) => r.id).join(" ")}`);
      case "move":
        return console.log(line(store.move(id!, target(), "cli")));
    }
  } catch (e) {
    fail((e as Error).message); // a store refusal: not found, wrong state
  }
}

/** `commons compare`: every refusal (usage, database, prompt file, a missing key, compare's own) before the first call; failed models are lines of the table, exit 0. */
async function compare(): Promise<void> {
  const models = (flags.models ?? "").split(",").map((m) => m.trim()).filter(Boolean);
  const maxTokensFlag = flags["max-tokens"];
  if (maxTokensFlag !== undefined && !/^\d+$/.test(maxTokensFlag)) return fail(USAGE, 2);
  const maxTokens = maxTokensFlag === undefined ? undefined : Number(maxTokensFlag);
  const { request, "prompt-file": promptFile } = flags;
  if (arg !== undefined || !models.length || (request === undefined) === (promptFile === undefined)) return fail(USAGE, 2);
  if (maxTokens === 0) return fail(USAGE, 2);
  const config = load({ allowMissingKeys: true }); // only the compared models' keys are required
  const { dbPath, opts } = storage(config);
  let source: CompareSource;
  if (request !== undefined) {
    if (!existsSync(dbPath)) return fail(`no conversations recorded in ${dbPath}`);
    source = { requestId: request };
  } else {
    let prompt = "";
    try {
      prompt = readFileSync(promptFile!, "utf8");
    } catch {
      return fail(`prompt file ${promptFile} cannot be read`);
    }
    if (!prompt.trim()) return fail(`prompt file ${promptFile} is empty`);
    source = { prompt };
    mkdirSync(opts.trajectoriesDir, { recursive: true });
  }
  try {
    const { store, sink } = openRun(config, dbPath, opts); // inside the try: a locked database is one line, not a stack
    const catalog = new Catalog(config);
    // the format resolve will use: the recorded row's (an absent row is compare's refusal), complete's anthropic for a prompt
    const endpoint = request === undefined ? undefined : (store.db.prepare("select endpoint from requests where id = ?").get(request) as { endpoint: string } | undefined)?.endpoint;
    if (request !== undefined && endpoint === undefined) return fail(`request ${request} not found`); // before the key check
    const format: Format = endpoint === "chat_completions" ? "openai" : "anthropic";
    for (const model of models) {
      let provider: string;
      try {
        provider = catalog.resolve(model, format).providerName;
      } catch {
        continue; // an unresolvable name is compare's refusal
      }
      const missing = keyMissing(config, provider);
      if (missing) return fail(`compare ${model}: ${missing} is not set`);
    }
    process.stdout.write(renderCompareTable(await runCompare({ catalog, store, log: sink.log, maxTokens }, { models, source })));
  } catch (e) {
    fail((e as Error).message); // a CompareError is its message
  }
}

/** `commons eval`: each selected flag re-run on this engine (§13 step 5), one eval_runs row; one line per case. Calls only what a case needs. */
async function evaluate(): Promise<void> {
  const ids = flags.ids?.split(",").map((s) => s.trim()).filter(Boolean);
  const bench = flags.label === "benchmark";
  if (flags.label !== undefined && !bench) return fail("--label: only benchmark", 2);
  if (bench ? flags.status !== undefined || ids !== undefined : arg !== undefined || (flags.status === undefined) === (ids === undefined) || (ids && !ids.length) || flags.yes || flags.models) return fail(USAGE, 2);
  if (arg !== undefined) return fail(USAGE, 2);
  const models = flags.models?.split(",").map((s) => s.trim()).filter(Boolean);
  const status = flags.status as "open" | "resolved" | "wont_fix" | undefined;
  if (status !== undefined && !["open", "resolved", "wont_fix"].includes(status)) return fail(`--status: ${status} is not one of open, resolved, wont_fix`);
  const config = load({ allowMissingKeys: true }); // a case whose model has no key fails as that case, inconclusive
  const { dbPath, opts } = storage(config);
  if (!existsSync(dbPath)) return fail(`no recordings yet at ${dbPath}`);
  try {
    const { db, store: records, runId, sink } = openRun(config, dbPath, opts); // inside the try: a locked database is one line, not a stack
    const catalog = new Catalog(config);
    const embedding = config.memory.embedding;
    // the request path's context deps, as serve builds them; preview embeddings are recorded in cv_commons
    const own = { catalog, store: records, conversationId: COMMONS_CONVERSATION, log: sink.log };
    const context: ContextDeps = {
      db, store: new MemoryStore(db, (t) => records.mask(t), undefined, today(config)), limit: config.memory.inject_limit, budgetBytes: config.memory.inject_budget_bytes, timeoutMs: 1800, log: sink.log,
      embedOf: embedding ? requestEmbedOf(own, embedding) : null, today: today(config), timezone: config.timezone,
    };
    const reflect = workerDeps(config, records, sink, runId).reflect;
    if (bench) {
      for (const m of models ?? []) if (!catalog.has(m)) return fail(`--models: ${m} is not a catalog model`, 2);
      const est = benchmarkEstimate(db, catalog, models);
      console.log(`benchmark: ${est.cases} cases, ${est.calls} calls${est.skipped ? ` (${est.skipped} cannot be rebuilt and are skipped)` : ""}, estimated cost ${est.usd === null ? "unknown (a model has no price)" : `$${est.usd.toFixed(4)}`}`);
      if (!flags.yes) return console.log("nothing was sent; add --yes to spend");
    }
    const out = await runEval({ db, context, reflect, compare: { catalog, store: records, log: sink.log }, runId }, bench ? { label: "benchmark", ...(models ? { models } : {}) } : ids ? { annotationIds: ids } : { status: status! }, "cli");
    console.log(`eval ${out.evalRunId}: ${out.cases} cases, ${out.passed} passed`);
    const rows = db.prepare("select r.annotation_id, r.passed, r.detail_json, a.label from eval_results r join annotations a on a.id = r.annotation_id where r.eval_run_id = ? order by r.annotation_id").all(out.evalRunId) as {
      annotation_id: string; passed: number | null; detail_json: string; label: string;
    }[];
    for (const r of rows) {
      const d = JSON.parse(r.detail_json) as { na?: boolean; reason?: string; runs?: { model: string; cost: number | null; ms: number | null; error?: string | null }[] };
      if (bench && d.runs) {
        for (const x of d.runs) console.log(`${r.annotation_id}  benchmark  ${x.model}  ${x.error ? `error ${x.error}` : `${x.cost === null ? "cost unknown" : `$${x.cost.toFixed(4)}`}  ${x.ms ?? "?"} ms`}`);
        continue;
      }
      const state = r.passed === 1 ? "passed" : r.passed === 0 ? "failed" : d.na ? "n/a" : d.reason ? "inconclusive" : "pending";
      console.log(`${r.annotation_id}  ${r.label}  ${state}${d.reason ? `  ${d.reason}` : ""}`);
    }
  } catch (e) {
    fail((e as Error).message); // an unknown annotation id
  }
}

/** `commons eval-retrieval`: recall, MRR, avoid rate and duplicate pairs of memory search over the retrieval flags and an optional JSON-lines set (M10 Stage 1); one line per missed or wrongly injected case. */
async function evalRetrieval(): Promise<void> {
  if (arg !== undefined) return fail(USAGE, 2);
  const config = load({ allowMissingKeys: true }); // the embedder is used only when its key is set, as the request path does
  const { dbPath, opts } = storage(config);
  if (!existsSync(dbPath)) return fail(`no recordings yet at ${dbPath}`);
  try {
    const { db, store: records, sink } = openRun(config, dbPath, opts); // inside the try: a locked database is one line, not a stack
    const embedding = config.memory.embedding;
    const own = { catalog: new Catalog(config), store: records, conversationId: COMMONS_CONVERSATION, log: sink.log };
    const context: ContextDeps = {
      db, store: new MemoryStore(db, (t) => records.mask(t), undefined, today(config)), limit: config.memory.inject_limit, budgetBytes: config.memory.inject_budget_bytes, timeoutMs: 1800, log: sink.log,
      embedOf: embedding ? requestEmbedOf(own, embedding) : null, today: today(config), timezone: config.timezone,
    };
    const r = await retrievalEval({ db, context }, { setPath: flags.set });
    const f = (n: number) => n.toFixed(3);
    console.log(`retrieval: ${r.cases} cases, recall ${f(r.recall)}, mrr ${f(r.mrr)}, avoid ${f(r.avoidRate)}, dup pairs ${r.dupPairs}`);
    for (const c of r.perCase) {
      const missed = c.expect.filter((id) => !c.got.includes(id));
      const wrong = c.avoid.filter((id) => c.got.includes(id));
      if (missed.length || wrong.length) console.log([c.source, missed.length ? `missed ${missed.join(",")}` : "", wrong.length ? `injected ${wrong.join(",")}` : ""].filter(Boolean).join("  "));
    }
  } catch (e) {
    fail((e as Error).message); // an unreadable set file, a malformed line, a search timeout
  }
}

/** --range 7d | 30d (ending today in tz) | <from>..<to> (local dates, both included). */
function rangeOf(text: string, tz: string): Range {
  if (text === "7d" || text === "30d") {
    const w = rangeWindow(text, tz);
    return { from: w.from, to: w.to, tz };
  }
  const m = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(text);
  if (!m || Number.isNaN(Date.parse(m[1]!)) || Number.isNaN(Date.parse(m[2]!)) || m[1]! > m[2]!) return fail(`--range: ${text} is not 7d, 30d or <from>..<to> (YYYY-MM-DD, from ≤ to)`, 2);
  return { from: m[1]!, to: m[2]!, tz };
}

/** `commons baseline`: every BASELINE_METRICS value over the range, written to measure.baselines_dir; prints the file's path (M10.6 §5). */
function baseline(): void {
  if (arg === "diff") return baselineDiff();
  if (arg !== undefined || !flags.range || !flags.label) return fail(USAGE, 2);
  const config = load({ allowMissingKeys: true }); // a report: no provider is called
  const tz = flags.tz ?? config.timezone;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
  } catch {
    return fail(`--tz: ${tz} is not an IANA time zone`, 2);
  }
  const range = rangeOf(flags.range, tz);
  const { dbPath, opts } = storage(config);
  if (!existsSync(dbPath)) return fail(`no recordings yet at ${dbPath}`);
  try {
    const { db } = openRun(config, dbPath, opts); // inside the try: a locked database is one line, not a stack
    const b = buildBaseline(db, range, flags.label, { thresholds: config.dashboard.thresholds, measure: config.measure, ...(flags.benchmark ? { benchmark: flags.benchmark } : {}) });
    console.log(writeBaseline(resolve(config.measure.baselines_dir), b));
  } catch (e) {
    fail((e as Error).message); // a bad label, an existing file
  }
}

/** `commons baseline diff <a> <b>`: a path, or a file name in measure.baselines_dir; one row per metric, better / worse / same; exit 0 (a report). */
function baselineDiff(): void {
  const [, , a, b, extra] = positionals;
  if (!a || !b || extra !== undefined) return fail(USAGE, 2);
  const config = load({ allowMissingKeys: true });
  const read = (name: string): Baseline => {
    const path = existsSync(name) ? name : join(resolve(config.measure.baselines_dir), name);
    try {
      return JSON.parse(readFileSync(path, "utf8")) as Baseline;
    } catch (e) {
      return fail(`${name}: ${(e as Error).message}`);
    }
  };
  process.stdout.write(renderDiff(diffBaselines(read(a), read(b))));
}

/** `commons benchmark suggest`: the free ranked list of conversations with measurable trouble, to pick benchmark cases by hand (M10.6 §6.2). Ids and numbers only. */
async function benchmark(): Promise<void> {
  if (arg !== "suggest") return fail(USAGE, 2);
  if ((flags.yes || flags.model) && !flags.review) return fail("--yes and --model belong to --review", 2);
  const top = flags.top === undefined ? (flags.review ? 10 : 20) : Number(flags.top);
  if (!Number.isInteger(top) || top < 1 || top > 100) return fail("--top: a whole number from 1 to 100", 2);
  const config = load({ allowMissingKeys: true }); // a report: no provider is called
  const tz = flags.tz ?? config.timezone;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
  } catch {
    return fail(`--tz: ${tz} is not an IANA time zone`, 2);
  }
  const range = rangeOf(flags.range ?? "30d", tz);
  const { dbPath } = storage(config);
  if (!existsSync(dbPath)) return fail(`no recordings yet at ${dbPath}`);
  try {
    const rows = candidates(openDb(dbPath), range, top, config.measure);
    if (flags.review) return await review(config, dbPath, rows.map((c) => c.conversation_id));
    if (!rows.length) console.log("no candidate in range");
    for (const c of rows) console.log(`${c.conversation_id}  score ${c.score.toFixed(2)}${c.marked ? "  marked" : ""}  ${c.reasons.map((r) => `${r.code} ${Number(r.value.toFixed(4))}`).join(", ")}`);
  } catch (e) {
    fail((e as Error).message);
  }
}

/** `--review` (§6.2): the estimate always, the calls only with --yes. The model is --model or measure.review_model; neither set means no call. */
async function review(config: Config, dbPath: string, ids: string[]): Promise<void> {
  const model = flags.model ?? config.measure.review_model;
  if (!model) return fail("--review needs a model: pass --model or set measure.review_model in commons.yaml (no default that spends)", 2);
  const entry = config.models.find((m) => m.name === model);
  if (!entry) return fail(`--model ${model} is not a catalog model`, 2);
  const keyless = keyMissing(config, entry.provider);
  if (keyless) return fail(`--model ${model}: ${keyless} is not set`);
  const { opts } = storage(config);
  const run = openRun(config, dbPath, opts);
  const mask = (t: string) => run.store.mask(t);
  const inputs = ids.map((id) => reviewInput(run.db, id, config.measure.review_max_chars, mask));
  const { own } = ownCalls(config, run.store, run.sink);
  const usd = reviewEstimate(own.catalog, model, inputs);
  console.log(`review: ${ids.length} conversations with ${model}, estimated cost ${usd === null ? "unknown (the model has no price)" : `$${usd.toFixed(4)}`}`);
  if (!ids.length) return;
  if (!flags.yes) return console.log("nothing was sent; add --yes to spend");
  const r = await reviewCandidates({ own, db: run.db, cfg: config.measure, event: (e) => run.sink.event(e), mask }, ids, model);
  console.log(`reviewed: ${r.reviewed}, failed: ${r.failed}`);
}

/**
 * `commons judge`: the routing outcome judge (§6.5), not memory.judge_model. Re-grades a sample of ladder chats with `--model` (required: the user
 * picks the paid model), stopping before a call that would pass `--max-usd`. Prints `key: value` lines.
 */
async function judge(): Promise<void> {
  if (arg !== undefined || !flags.model) return fail(USAGE, 2);
  const sample = Number((flags.sample ?? "20%").replace(/%$/, ""));
  if (!(sample > 0 && sample <= 100)) return fail(`--sample: ${flags.sample} is not a percentage between 0 and 100`, 2);
  const days = /^(\d+)d$/.exec(flags.since ?? "7d");
  if (!days) return fail(`--since: ${flags.since} is not a number of days like 7d`, 2);
  const maxUsd = Number(flags["max-usd"] ?? "0.50");
  if (!(maxUsd >= 0)) return fail(`--max-usd: ${flags["max-usd"]} is not a number`, 2);
  const config = load({ allowMissingKeys: true });
  const entry = config.models.find((m) => m.name === flags.model);
  const keyless = entry && keyMissing(config, entry.provider);
  if (keyless) return fail(`--model ${flags.model}: ${keyless} is not set`);
  const { dbPath, opts } = storage(config);
  if (!existsSync(dbPath)) return fail(`no recordings yet at ${dbPath}`);
  try {
    const { db, store: records, sink } = openRun(config, dbPath, opts); // inside the try: a locked database is one line, not a stack
    const { own } = ownCalls(config, records, sink); // calls recorded on cv_commons with purpose "route_judge"
    const since = new Date(Date.now() - Number(days[1]) * 86_400_000).toISOString();
    const r = await runJudge({ db, catalog: own.catalog, config, own }, { samplePct: sample, since, model: flags.model, maxUsd });
    const share = (n: number | null) => (n === null ? "n/a" : `${Math.round(n * 100)}%`);
    console.log([`graded: ${r.graded}`, `cost_usd: ${r.costUsd.toFixed(4)}`, `agree_task: ${share(r.agreeTask)}`, `agree_label_ok: ${share(r.agreeLabel)}`, `stopped_at_budget: ${r.stoppedAtBudget}`].join("\n"));
  } catch (e) {
    fail((e as Error).message); // a ladder model or an uncatalogued one as --model, a failed call
  }
}

const commands: Record<string, () => void | Promise<void>> = { init, serve, dashboard, cost, check, memory, reflect, compare, eval: evaluate, "eval-retrieval": evalRetrieval, baseline, benchmark, judge };
(commands[command ?? ""] ?? (() => fail(USAGE, 2)))();
