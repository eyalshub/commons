#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Catalog } from "./catalog.ts";
import { type Config, defaultConfigText, loadConfig } from "./config.ts";
import { type PriceOverride, priceRequests, renderCostTable } from "./cost.ts";
import { openDb } from "./db.ts";
import { COMMONS_CONVERSATION, embed } from "./llm.ts";
import { MemoryStore } from "./memory/store.ts";
import { RecordStore, type TypedError } from "./record.ts";
import { createServer } from "./server.ts";
import { TurnTracker } from "./turns.ts";

const USAGE = `usage: commons init | serve [--config path] | cost [<conversation> | --last] [--input N --output N --cache-read N --cache-write N] | check`;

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

/** data_dir resolved against cwd; returns the db path and the store's options (nothing is created here). */
function storage(config: Config) {
  const dataDir = resolve(config.data_dir);
  const trajectoriesDir = join(dataDir, "trajectories");
  const ownSecrets = Object.values(config.providers).map((p) => p.key).filter((k): k is string => !!k);
  return { dbPath: join(dataDir, "commons.db"), opts: { trajectoriesDir, storeBodies: config.trajectory.store_bodies, maskSecrets: config.trajectory.mask_secrets, ownSecrets } };
}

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
  const { dbPath, opts } = storage(config);
  mkdirSync(opts.trajectoriesDir, { recursive: true });
  const db = openDb(dbPath);
  const store = new RecordStore(db, opts);
  const catalog = new Catalog(config);
  const log = (e: TypedError) => console.error(JSON.stringify(e));
  // shortcut: request-path embeddings are recorded under cv_commons, not the conversation they served; EmbedOf carries no conversation id
  const own = { catalog, store, conversationId: COMMONS_CONVERSATION, log };
  const embedding = config.memory.embedding;
  const context = {
    db, store: new MemoryStore(db, (t: string) => store.mask(t)), limit: config.memory.inject_limit, timeoutMs: 300, log,
    embedOf: embedding ? (text: string) => embed(own, { ...embedding, text, timeoutMs: 300 }) : null,
    today: () => new Date().toISOString().slice(0, 10),
  };
  const server = createServer({
    config, catalog, store, turns: new TurnTracker(store), context,
    // one line per completed request so traffic is visible without `cost`; never a body or a header
    onRequest: (status, rec) => console.log(`${status} ${rec.servedModel} ${rec.usage.input ?? "-"}|${rec.usage.cache_read ?? "-"}|${rec.usage.output ?? "-"} tokens ${rec.durationMs} ms`),
  });
  server.on("error", (e: NodeJS.ErrnoException) => fail(e.code === "EADDRINUSE" ? `port ${config.port} is in use` : e.message));
  server.listen(config.port, "127.0.0.1", () => { // loopback only: the provider keys sit behind this port
    const port = (server.address() as AddressInfo).port;
    console.log(
      `commons listening on http://localhost:${port}\n` +
        `point your agent at it:\n  ANTHROPIC_BASE_URL=http://localhost:${port}\n  OPENAI_BASE_URL=http://localhost:${port}/v1\n` +
        `name the project once per repository, in .claude/settings.json:\n  { "env": { "ANTHROPIC_CUSTOM_HEADERS": "x-commons-project: <name>" } }`,
    );
  });
}

function cost(): void {
  const config = load({ allowMissingKeys: true }); // a report needs the prices, not the credentials
  const { dbPath, opts } = storage(config);
  if (!existsSync(dbPath)) fail(`no recordings yet at ${dbPath}`);
  const store = new RecordStore(openDb(dbPath), opts);
  const id = arg ?? (store.db.prepare("select id from conversations order by last_at desc limit 1").get() as { id: string } | undefined)?.id;
  if (!id) fail(flags.last || !arg ? `no conversations recorded in ${dbPath}` : USAGE);
  if (!store.conversation(id)) fail(`no conversation ${id} in ${dbPath}`);
  const given: [keyof PriceOverride, string, string | undefined][] = [["in", "input", flags.input], ["out", "output", flags.output], ["cache_read", "cache-read", flags["cache-read"]], ["cache_write", "cache-write", flags["cache-write"]]];
  const override: PriceOverride = {};
  for (const [k, flag, v] of given) {
    if (v === undefined) continue;
    if (Number.isNaN(Number(v))) fail(`--${flag}: ${v} is not a number`);
    override[k] = Number(v);
  }
  process.stdout.write(renderCostTable(priceRequests(store.requests(id), new Catalog(config), Object.keys(override).length ? override : undefined)));
}

function check(): void {
  const script = fileURLToPath(new URL("../scripts/check-no-private-material.mjs", import.meta.url));
  process.exit(spawnSync(process.execPath, [script, process.cwd()], { stdio: "inherit" }).status ?? 1);
}

const commands: Record<string, () => void> = { init, serve, cost, check };
(commands[command ?? ""] ?? (() => fail(USAGE, 2)))();
