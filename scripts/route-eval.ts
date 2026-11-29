// Jev router §9: replays stored ladder chats through the production Jev questions and policy (spec §5), on a COPY of commons.db (read-only).
// Paid (about $0.00005 per Jev call): the user approves each run. Prints counts only, never message text or the key; --show adds the first
// 60 characters of each changed first decision.
// Usage: node scripts/route-eval.ts --db <copy.db> [--since YYYY-MM-DD] [--turns] [--permute] [--show] [--config commons.yaml]
import { resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { routeText } from "../src/classify.ts";
import { loadConfig, type JevConfig } from "../src/config.ts";
import { jevJudge, jevRung, jevState, type JevResult } from "../src/jev.ts";

const { values: args } = parseArgs({
  options: { db: { type: "string" }, since: { type: "string", default: "1970-01-01" }, turns: { type: "boolean" }, permute: { type: "boolean" }, show: { type: "boolean" }, config: { type: "string" } },
});
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(2);
};
if (!args.db) fail("--db <copy.db> is required");
const dbPath = resolve(args.db!);
// the live file (./.commons/commons.db or ~/.commons/commons.db): never read it while serve writes it
if (dbPath.toLowerCase().endsWith(`${sep}.commons${sep}commons.db`)) fail(`${args.db} is the live database: use a copy`);
if (!/^\d{4}-\d{2}-\d{2}$/.test(args.since!)) fail("--since must be YYYY-MM-DD");

// spec §4 defaults; shortcut: duplicated from config.ts's zod defaults, upgrade if they drift (--config reads the real ones)
const DEFAULTS: Omit<JevConfig, "key"> = { model: "jev-1.14.0", url: "https://api.typesafe.ai/v1/systemone", timeout_ms: 1000, max_chars: 6000, context_turns: 4, context_chars: 400,
  price_in_per_mtok: 0.042, small_p: 0.6, min_confidence: 0.5, strong_p: 0.35, opener_p: 0.7, turn_checks: true };
const config = args.config ? loadConfig(args.config, process.env, { allowMissingKeys: true }) : undefined;
if (config && dbPath.toLowerCase() === resolve(config.data_dir, "commons.db").toLowerCase()) fail(`${args.db} is the live database: use a copy`);
const fromConfig = config?.routing.jev;
const key = fromConfig?.key || process.env.TYPESAFE_API_KEY;
if (!key) fail("no Jev key: set routing.jev.key in --config, or TYPESAFE_API_KEY");
const cfg: JevConfig = { ...DEFAULTS, ...fromConfig, key: key! };

const db = new DatabaseSync(dbPath, { readOnly: true });
const chats = db
  .prepare("select conversation_id id from route_decisions where rung is not null group by conversation_id having min(at) >= ? order by min(at)")
  .all(`${args.since}T00:00:00.000Z`) as { id: string }[];
const firstDecision = db.prepare("select family, rung from route_decisions where conversation_id = ? and rung is not null order by at, rowid limit 1");
const spend = db.prepare("select coalesce(sum(cost_usd), 0) usd from requests where conversation_id = ? and origin = 'client'");
const requests = db.prepare("select request_json, coalesce(usage_input, 0) + coalesce(cache_read, 0) + coalesce(cache_write, 0) context from requests where conversation_id = ? and origin = 'client' and purpose is null order by seq");

// the family question with its options in reverse order (--permute): a fetch that rewrites the request body
const reversed: typeof fetch = (url, init) => {
  const body = JSON.parse(String(init!.body));
  const c = body.questions.family.criteria;
  body.questions.family.criteria = Object.fromEntries(Object.entries(c).reverse());
  return fetch(url, { ...init, body: JSON.stringify(body) });
};

const stats = { calls: 0, failures: 0, ms: [] as number[], cost: 0 };
const judge = async (body: Record<string, unknown>, first: boolean, f: typeof fetch = fetch): Promise<JevResult> => {
  const r = await jevJudge(cfg, jevState(body, cfg, first), first, f);
  stats.calls++;
  stats.ms.push(r.ms);
  if (r.ok) stats.cost += r.answer.costUsd;
  else stats.failures++;
  return r;
};

const shift = new Map<string, { n: number; usd: number }>();
const counts = { chats: 0, badjson: 0, noTurn: 0, firstFailed: 0, openers: 0, rebinds: 0, upgrades: 0, shadowDown: 0, permuteAsked: 0, permuteAgree: 0 };
const upgradeContext: number[] = [];
const shown: string[] = [];

for (const { id } of chats) {
  counts.chats++;
  // person turns: the newest user text changes across the chat's client requests
  const turns: { body: Record<string, unknown>; text: string; context: number }[] = [];
  for (const r of requests.all(id) as { request_json: string | null; context: number }[]) {
    if (!r.request_json) continue;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(r.request_json);
    } catch {
      counts.badjson++; // e.g. a body the trajectory masker broke (spec §10.6)
      continue;
    }
    const text = routeText(body).text;
    if (text && text !== turns.at(-1)?.text) turns.push({ body, text, context: r.context });
  }
  if (!turns.length) {
    counts.noTurn++;
    continue;
  }
  const stored = firstDecision.get(id) as { family: string; rung: number };
  const first = await judge(turns[0]!.body, true);
  if (!first.ok) {
    counts.firstFailed++;
    continue;
  }
  if (args.permute) {
    const p = await judge(turns[0]!.body, true, reversed);
    if (p.ok) {
      counts.permuteAsked++;
      if (p.answer.family === first.answer.family) counts.permuteAgree++;
    }
  }
  // spec §5.2–§5.3 (signals and pools are not simulated: the policy's rung only)
  let provisional = first.answer.opener >= cfg.opener_p;
  let rung = provisional ? 1 : jevRung(first.answer, cfg).rung;
  let upgraded = false;
  if (provisional) counts.openers++;
  for (const t of args.turns ? turns.slice(1) : []) {
    if (provisional) {
      const r = await judge(t.body, true);
      // a failed call continues here because the script simulates no signals or rules (the code takes the bound path since the Stage 3 fix)
      if (!r.ok || r.answer.opener >= cfg.opener_p) continue;
      provisional = false;
      rung = jevRung(r.answer, cfg).rung;
      counts.rebinds++;
    } else if (!upgraded) {
      const r = await judge(t.body, false);
      if (!r.ok) continue;
      const to = jevRung(r.answer, cfg).rung;
      if (to > rung) {
        rung = to;
        upgraded = true;
        counts.upgrades++;
        upgradeContext.push(t.context);
      } else if (to < rung) counts.shadowDown++;
    }
  }
  const simFirst = provisional && !args.turns ? 1 : rung; // with --turns, the rung after any rebind and upgrade
  const k = `${stored.rung} → ${simFirst}`;
  const s = shift.get(k) ?? { n: 0, usd: 0 };
  s.n++;
  s.usd += (spend.get(id) as { usd: number }).usd;
  shift.set(k, s);
  if (args.show && stored.rung !== simFirst) shown.push(`${k}  ${turns[0]!.text.replace(/\s+/g, " ").slice(0, 60)}`);
}

const usd = (x: number) => `$${x.toFixed(x < 0.01 ? 5 : 2)}`;
const mean = stats.ms.length ? Math.round(stats.ms.reduce((a, b) => a + b, 0) / stats.ms.length) : 0;
console.log(`chats ${counts.chats} since ${args.since} (prompt as in src/jev.ts; ${args.turns ? "every turn" : "first messages only"})`);
console.log(`skipped: bad JSON bodies ${counts.badjson}, chats with no person turn ${counts.noTurn}, first call failed ${counts.firstFailed}`);
console.log(`\nstored first rung → simulated rung${args.turns ? " (after rebind / upgrade)" : ""}`);
for (const [k, v] of [...shift].sort()) console.log(`  ${k}  chats ${String(v.n).padStart(3)}  actual spend ${usd(v.usd)}`);
console.log(`\nopeners ${counts.openers}  provisional rebinds ${counts.rebinds}  upgrades ${counts.upgrades}  shadow downs ${counts.shadowDown}`);
if (upgradeContext.length) console.log(`context tokens at each upgrade: ${upgradeContext.join(", ")}`);
console.log(`Jev calls ${stats.calls}  failures ${stats.failures}  mean ${mean} ms  max ${stats.ms.length ? Math.max(...stats.ms) : 0} ms  cost ${usd(stats.cost)}`);
if (args.permute) console.log(`family agreement with the options reversed: ${counts.permuteAgree}/${counts.permuteAsked}`);
if (shown.length) console.log(`\nchanged first decisions (first 60 characters):\n${shown.map((s) => `  ${s}`).join("\n")}`);
