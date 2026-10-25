import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { Config, Price } from "./config.ts";

/** The engine run that owns every row written before M6 (created by migration 1). */
export const LEGACY_RUN = "run_legacy";
export type EngineRun = { id: string; kind: "serve" | "cli"; command: string | null; version: string; configHash: string };

type Obj = Record<string, unknown>;

/** Keys sorted at every depth, so the hash does not depend on the YAML's order. */
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Obj)[k])])) : v;

/** Each entry of a name → object group without `field`. */
const without = (group: unknown, field: string): unknown =>
  group && typeof group === "object" ? Object.fromEntries(Object.entries(group as Obj).map(([n, e]) => [n, { ...(e as Obj), [field]: undefined }])) : group;

/** sha256 hex of the config JSON with every provider `key` and client profile `token` removed; stable key order. */
export function configHash(config: Config): string {
  const { providers, clients } = config as Config & { clients?: unknown }; // clients: M6 Stage 2 profiles
  const bare = { ...config, providers: without(providers, "key"), ...(clients === undefined ? {} : { clients: without(clients, "token") }) };
  return createHash("sha256").update(JSON.stringify(sorted(bare))).digest("hex");
}

/** Model name → price; models without a price are omitted. */
export function priceSnapshot(config: Config): Record<string, Price> {
  return Object.fromEntries(config.models.filter((m) => m.price).map((m) => [m.name, m.price!]));
}

/** Adds a used discovered price to a run's snapshot; an existing key is never changed, so a run's cost never changes after the fact (C3). */
export function addRunPrice(db: DatabaseSync, runId: string, model: string, price: Price): void {
  const path = `$.${JSON.stringify(model)}`; // a quoted label: '.', ':', '/' and '"' in a model name stay part of the key
  db.prepare("update engine_runs set price_json = json_set(price_json, ?, json(?)) where id = ? and json_type(price_json, ?) is null").run(
    path, JSON.stringify(price), runId, path,
  );
}

const root = new URL("../", import.meta.url);
const read = (path: string): string | null => {
  try {
    return readFileSync(new URL(path, root), "utf8").trim();
  } catch {
    return null;
  }
};

/** The checkout's commit: .git/HEAD, or the loose ref it names; null when unreadable. shortcut: a ref only in packed-refs gives null, read packed-refs if that matters */
function gitSha(): string | null {
  const head = read(".git/HEAD");
  const ref = head?.match(/^ref: (.+)$/)?.[1];
  const sha = ref ? read(`.git/${ref}`) : head;
  return sha && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

/** Inserts this process's engine run (price snapshot of the catalog at start), then backfills the legacy run. */
export function startRun(db: DatabaseSync, config: Config, kind: "serve" | "cli", command: string | null, now = new Date().toISOString()): EngineRun {
  const run: EngineRun = { id: `run_${randomBytes(8).toString("hex")}`, kind, command, version: (JSON.parse(read("package.json")!) as { version: string }).version, configHash: configHash(config) };
  db.prepare("insert into engine_runs(id, kind, command, started_at, version, git_sha, config_hash, price_json) values (?, ?, ?, ?, ?, ?, ?, ?)").run(
    run.id, kind, command, now, run.version, gitSha(), run.configHash, JSON.stringify(priceSnapshot(config)),
  );
  backfill(db, config);
  return run;
}

/** Legacy request_meta rows of kind unknown take a provider's kind by served model: (kind, run id, model name). Shared with the EXPLAIN test. */
export const BACKFILL_KIND_SQL = `update request_meta set provider_kind = ? where run_id = ? and provider_kind = 'unknown'
    and (select served_model from requests r where r.id = request_meta.request_id) = ?`;

/** Idempotent: the legacy run's empty price snapshot becomes this catalog's; legacy rows of kind unknown whose served model is a catalog model take its provider's kind. */
export function backfill(db: DatabaseSync, config: Config): void {
  db.prepare("update engine_runs set price_json = ? where id = ? and price_json = '{}'").run(JSON.stringify(priceSnapshot(config)), LEGACY_RUN);
  if (!db.prepare("select 1 from request_meta where run_id = ? and provider_kind = 'unknown' limit 1").get(LEGACY_RUN)) return;
  // driven from request_meta: the served model is a primary-key lookup per row, never a scan of requests
  const update = db.prepare(BACKFILL_KIND_SQL);
  for (const m of config.models) {
    const kind = config.providers[m.provider]?.kind;
    if (kind) update.run(kind, LEGACY_RUN, m.name);
  }
}
