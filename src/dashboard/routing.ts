import type { DatabaseSync } from "node:sqlite";
import type { Catalog } from "../catalog.ts";
import type { Config } from "../config.ts";
import { priceRequests, type PricedRow } from "../cost.ts";
import type { RouteTier } from "../route-rules.ts";
import { AUTO_ALIAS } from "../router.ts";
import { addRunPrice } from "../runs.ts";
import { todayIn } from "../time.ts";
import { PRICED_COLUMNS, PRICED_JOINS, SNAPSHOT_ONLY } from "./spend.ts";

type Win = { fromIso: string; toIso: string; tz: string };
type Decider = "model" | "rules" | "cap" | "upgrade" | "signal";
const TIERS: RouteTier[] = ["fast", "balanced", "code", "deep"];
export const REGRET_MIN = 5; // fewer conversations than this in a group: regret n/a

/** The model savings are measured against: `routing.baseline`, else what commons-auto's pick resolves to (today's behaviour). */
export function baselineModel(config: Config, catalog: Catalog): string | undefined {
  if (config.routing.baseline) return config.routing.baseline;
  try {
    return catalog.resolve(AUTO_ALIAS, "openai").model;
  } catch {
    return undefined;
  }
}

/** M11 §7a.1: at serve start the baseline's and the classifier's prices enter the run snapshot, so savings stay snapshot-priced. False when the baseline has no price. */
export function snapshotRoutingPrices(db: DatabaseSync, runId: string, config: Config, catalog: Catalog): boolean {
  let ok = false;
  for (const [i, m] of [baselineModel(config, catalog), config.routing.classifier].entries()) {
    const p = m ? catalog.price(m) : undefined;
    if (m && p) addRunPrice(db, runId, m, p);
    if (i === 0) ok = !!p;
  }
  return ok;
}

/**
 * M11 §6.3, §7a.6 and Amendment A §10.3 over a window. Counted rows: client rows of conversations with a decision, from their first decision on.
 * saved = baseline − actual − overhead (the classifier calls); baseline = the same usage at the baseline's snapshot price (provider-reported cost ignored).
 * Regret per first tier: the share of conversations that later had a route.signal event or an upgrade/signal decision.
 */
export function routeSavings(db: DatabaseSync, w: Win, baseline: string | undefined) {
  const decisions = db
    .prepare("select conversation_id, at, tier, model, decided_by, reason from route_decisions where at < ? order by at, rowid")
    .all(w.toIso) as { conversation_id: string; at: string; tier: RouteTier; model: string; decided_by: Decider; reason: string }[];
  const firstOf = new Map<string, { at: string; tier: RouteTier; model: string; by: Decider; explored: boolean; later: boolean }>();
  for (const d of decisions) {
    const f = firstOf.get(d.conversation_id);
    if (!f) firstOf.set(d.conversation_id, { at: d.at, tier: d.tier, model: d.model, by: d.decided_by, explored: d.reason.startsWith("explore;"), later: false });
    else if (d.decided_by === "upgrade" || d.decided_by === "signal") f.later = true;
  }
  const signalled = new Set((db.prepare("select distinct conversation_id from events where code = 'route.signal' and at < ?").all(w.toIso) as { conversation_id: string }[]).map((r) => r.conversation_id));

  const rows = (db.prepare(`select ${PRICED_COLUMNS} from requests r ${PRICED_JOINS} where r.at >= ? and r.at < ? and r.conversation_id in (select conversation_id from route_decisions)`).all(w.fromIso, w.toIso) as PricedRow[])
    .filter((r) => r.at >= firstOf.get(r.conversation_id)!.at);
  const client = rows.filter((r) => r.origin === "client");
  const overheadRows = rows.filter((r) => r.origin === "commons" && r.purpose === "route");
  const cost = (rs: PricedRow[]) => priceRequests(rs, SNAPSHOT_ONLY);
  const actualOf = (rs: PricedRow[]) => { const c = cost(rs); return c.agent + c.side + c.overhead; };
  const asBaseline = baseline ? client.map((r) => ({ ...r, served_model: baseline, cost_usd: null })) : [];
  const base = baseline ? cost(asBaseline) : undefined;
  const reason = !baseline ? "no baseline model" : base!.unknownModels.length ? `no snapshot price for ${baseline}` : undefined;
  const baseline_usd = reason ? null : base!.agent + base!.side;
  const actual_usd = actualOf(client);
  const overhead_usd = actualOf(overheadRows);
  const saved_usd = baseline_usd === null ? null : baseline_usd - actual_usd - overhead_usd;

  const days = new Map<string, { date: string; baseline_usd: number | null; actual_usd: number }>();
  client.forEach((r, i) => {
    const date = todayIn(w.tz, new Date(r.at));
    const d = days.get(date) ?? days.set(date, { date, baseline_usd: reason ? null : 0, actual_usd: 0 }).get(date)!;
    d.actual_usd += actualOf([r]);
    if (d.baseline_usd !== null) { const b = cost([asBaseline[i]!]); d.baseline_usd += b.agent + b.side; }
  });

  const inWindow = [...firstOf].filter(([, f]) => f.at >= w.fromIso);
  const tiers = Object.fromEntries(TIERS.map((t) => [t, { conversations: 0, actual_usd: 0 }])) as Record<RouteTier, { conversations: number; actual_usd: number }>;
  for (const [, f] of inWindow) tiers[f.tier].conversations++;
  for (const r of client) tiers[firstOf.get(r.conversation_id)!.tier].actual_usd += actualOf([r]);
  const deciders = { model: 0, rules: 0, cap: 0, upgrade: 0, signal: 0 } as Record<Decider, number>;
  for (const d of decisions) if (d.at >= w.fromIso) deciders[d.decided_by]++;
  const regretOf = (pick: (f: { tier: RouteTier; model: string; by: Decider }) => string) => {
    const g = new Map<string, { n: number; regret: number }>();
    for (const [id, f] of inWindow) {
      const k = pick(f);
      const e = g.get(k) ?? g.set(k, { n: 0, regret: 0 }).get(k)!;
      e.n++;
      if (f.later || signalled.has(id)) e.regret++;
    }
    return Object.fromEntries([...g].map(([k, e]) => [k, { conversations: e.n, regretted: e.regret, pct: e.n < REGRET_MIN ? null : e.regret / e.n }]));
  };
  // per first model: chats (explored ones counted apart), their actual cost from the first decision on; regret is in regret.by_model
  const models = new Map<string, { model: string; tier: RouteTier; conversations: number; explored: number; actual_usd: number }>();
  for (const [, f] of inWindow) {
    const m = models.get(f.model) ?? models.set(f.model, { model: f.model, tier: f.tier, conversations: 0, explored: 0, actual_usd: 0 }).get(f.model)!;
    m.conversations++;
    if (f.explored) m.explored++;
  }
  for (const r of client) { const m = models.get(firstOf.get(r.conversation_id)!.model); if (m) m.actual_usd += actualOf([r]); }
  const classifier_failures = (db.prepare("select count(*) as n from events where code = 'route.classifier_failed' and at >= ? and at < ?").get(w.fromIso, w.toIso) as { n: number }).n;

  return {
    baseline: baseline ?? null, baseline_usd, actual_usd, overhead_usd, saved_usd,
    saved_pct: saved_usd === null || !baseline_usd ? null : saved_usd / baseline_usd,
    ...(reason ? { reason } : {}),
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    tiers, deciders, classifier_failures,
    regret: { by_tier: regretOf((f) => f.tier), by_decider: regretOf((f) => f.by), by_model: regretOf((f) => f.model) },
    models: [...models.values()].sort((a, b) => b.conversations - a.conversations),
  };
}
