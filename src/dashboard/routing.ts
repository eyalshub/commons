import type { DatabaseSync } from "node:sqlite";
import type { Catalog } from "../catalog.ts";
import type { Config, Family, Rung } from "../config.ts";
import { priceRequests, type PricedRow } from "../cost.ts";
import type { RouteTier } from "../route-rules.ts";
import { AUTO_ALIAS } from "../router.ts";
import { addRunPrice } from "../runs.ts";
import { todayIn } from "../time.ts";
import { percentile } from "./queries.ts";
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
export function routeSavings(db: DatabaseSync, w: Win, baseline: string | undefined, excludeLadder = false) {
  const decisions = db
    .prepare("select conversation_id, at, tier, model, decided_by, reason, rung from route_decisions where at < ? order by at, rowid")
    .all(w.toIso) as { conversation_id: string; at: string; tier: RouteTier; model: string; decided_by: Decider; reason: string; rung: number | null }[];
  const firstOf = new Map<string, { at: string; tier: RouteTier; model: string; by: Decider; explored: boolean; later: boolean; ladder: boolean }>();
  for (const d of decisions) {
    const f = firstOf.get(d.conversation_id);
    if (!f) firstOf.set(d.conversation_id, { at: d.at, tier: d.tier, model: d.model, by: d.decided_by, explored: d.reason.startsWith("explore;"), later: false, ladder: d.rung !== null });
    else if (d.decided_by === "upgrade" || d.decided_by === "signal") f.later = true;
  }
  // routing ladder §6.6: with excludeLadder the M11 tier, decider, regret and model groups leave out chats a ladder decision started (they are in ladderTable)
  const m11 = (conversationId: string) => !excludeLadder || !firstOf.get(conversationId)!.ladder;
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
  // Jev router §9: Jev calls of the counted chats, from their first decision on, are routing overhead too (no request row: route_judgments.cost_usd)
  const judged = (db.prepare("select conversation_id, at, cost_usd from route_judgments where at >= ? and at < ? and cost_usd is not null").all(w.fromIso, w.toIso) as { conversation_id: string; at: string; cost_usd: number }[])
    .filter((j) => { const f = firstOf.get(j.conversation_id); return !!f && j.at >= f.at; });
  const overhead_usd = actualOf(overheadRows) + judged.reduce((s, j) => s + j.cost_usd, 0);
  const saved_usd = baseline_usd === null ? null : baseline_usd - actual_usd - overhead_usd;

  const days = new Map<string, { date: string; baseline_usd: number | null; actual_usd: number }>();
  client.forEach((r, i) => {
    const date = todayIn(w.tz, new Date(r.at));
    const d = days.get(date) ?? days.set(date, { date, baseline_usd: reason ? null : 0, actual_usd: 0 }).get(date)!;
    d.actual_usd += actualOf([r]);
    if (d.baseline_usd !== null) { const b = cost([asBaseline[i]!]); d.baseline_usd += b.agent + b.side; }
  });

  const inWindow = [...firstOf].filter(([id, f]) => f.at >= w.fromIso && m11(id));
  const tiers = Object.fromEntries(TIERS.map((t) => [t, { conversations: 0, actual_usd: 0 }])) as Record<RouteTier, { conversations: number; actual_usd: number }>;
  for (const [, f] of inWindow) tiers[f.tier].conversations++;
  for (const r of client) if (m11(r.conversation_id)) tiers[firstOf.get(r.conversation_id)!.tier].actual_usd += actualOf([r]);
  const deciders = { model: 0, rules: 0, cap: 0, upgrade: 0, signal: 0 } as Record<Decider, number>;
  for (const d of decisions) if (d.at >= w.fromIso && m11(d.conversation_id)) deciders[d.decided_by]++;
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
  for (const r of client) { const m = m11(r.conversation_id) && models.get(firstOf.get(r.conversation_id)!.model); if (m) m.actual_usd += actualOf([r]); }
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

// ---- Routing ladder §6.6: the Routing page's tables. They read route_decisions and route_outcomes only, never the catalog,
// so a model removed from commons.yaml keeps its past rows (Review Focus 5).

type LadderFirst = {
  conversationId: string; at: string; family: Family; rung: Rung; model: string; reason: string;
  classifierModel: string | null; classifierPrompt: string | null; escalated: boolean;
};
/** Each conversation's first decision when it has a rung and falls in the window; escalated = a later upgrade or signal decision. */
function ladderFirsts(db: DatabaseSync, w: Win): LadderFirst[] {
  const rows = db
    .prepare("select conversation_id, at, model, decided_by, reason, family, rung, classifier_model, classifier_prompt from route_decisions where at < ? order by at, rowid")
    .all(w.toIso) as { conversation_id: string; at: string; model: string; decided_by: Decider; reason: string; family: Family | null; rung: Rung | null; classifier_model: string | null; classifier_prompt: string | null }[];
  const first = new Map<string, LadderFirst & { ladder: boolean }>();
  for (const d of rows) {
    const f = first.get(d.conversation_id);
    if (!f) first.set(d.conversation_id, { conversationId: d.conversation_id, at: d.at, family: d.family!, rung: d.rung!, model: d.model, reason: d.reason, classifierModel: d.classifier_model, classifierPrompt: d.classifier_prompt, escalated: false, ladder: d.rung !== null });
    else if (d.decided_by === "upgrade" || d.decided_by === "signal") f.escalated = true;
  }
  return [...first.values()].filter((f) => f.ladder && f.at >= w.fromIso);
}

type Graded = { task: string; label_ok: number | null };
const latestOutcome = (db: DatabaseSync, source: "reflection" | "judge") => {
  const q = db.prepare("select task, label_ok from route_outcomes where conversation_id = ? and source = ? order by at desc, rowid desc limit 1");
  return (conversationId: string) => q.get(conversationId, source) as Graded | undefined;
};
const SUCCESS: Record<string, number> = { done: 1, partial: 0.5, failed: 0 }; // unclear: left out
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const FAMILIES: Family[] = ["chat", "code", "deep"];

export type LadderRow = {
  family: Family; rung: Rung; model: string; conversations: number; graded: number; success: number | null; judgeSuccess: number | null;
  escalatedPct: number | null; costPerConv: number | null; tokensPerConv: number | null; score: number | null;
};

/**
 * One row per first ladder decision's family × rung × model. Success: done 1, partial 0.5, failed 0 over the latest reflection row, unclear left out;
 * an escalated chat is 0 for the model that started it (§5.4); judgeSuccess the same over the chats with a judge row. Cost and tokens: the chat's client rows from
 * its first decision on; costPerConv null when any row has an unknown price. score = success − lambda × costPerConv. Under REGRET_MIN graded → null.
 */
export function ladderTable(db: DatabaseSync, w: Win, lambda: number): LadderRow[] {
  const reflection = latestOutcome(db, "reflection");
  const judge = latestOutcome(db, "judge");
  const rowsOf = db.prepare(`select ${PRICED_COLUMNS} from requests r ${PRICED_JOINS} where r.conversation_id = ? and r.origin = 'client' and r.at >= ? and r.at < ?`);
  const groups = new Map<string, { first: LadderFirst; n: number; escalated: number; success: number[]; judged: number[]; usd: number; unknown: boolean; tokens: number }>();
  for (const f of ladderFirsts(db, w)) {
    const key = `${f.family}|${f.rung}|${f.model}`;
    const g = groups.get(key) ?? groups.set(key, { first: f, n: 0, escalated: 0, success: [], judged: [], usd: 0, unknown: false, tokens: 0 }).get(key)!;
    g.n++;
    if (f.escalated) g.escalated++;
    const valueOf = (o: Graded | undefined) => (f.escalated ? 0 : o ? SUCCESS[o.task] : undefined);
    const r = valueOf(reflection(f.conversationId));
    const jo = judge(f.conversationId);
    const j = jo && valueOf(jo); // judge: only chats the judge graded, else every escalated chat would count as a judge 0
    if (r !== undefined) g.success.push(r);
    if (j !== undefined) g.judged.push(j);
    const rows = rowsOf.all(f.conversationId, f.at, w.toIso) as PricedRow[];
    const c = priceRequests(rows, SNAPSHOT_ONLY);
    g.usd += c.agent + c.side;
    if (c.lines.some((l) => l.unknown)) g.unknown = true;
    for (const x of rows) g.tokens += (x.usage_input ?? 0) + (x.usage_output ?? 0) + (x.cache_read ?? 0) + (x.cache_write ?? 0);
  }
  return [...groups.values()]
    .map(({ first, n, escalated, success, judged, usd, unknown, tokens }): LadderRow => {
      const enough = success.length >= REGRET_MIN;
      const s = enough ? mean(success) : null;
      const costPerConv = unknown ? null : usd / n;
      return {
        family: first.family, rung: first.rung, model: first.model, conversations: n, graded: success.length, success: s, judgeSuccess: judged.length >= REGRET_MIN ? mean(judged) : null,
        escalatedPct: escalated / n, costPerConv, tokensPerConv: tokens / n, score: s === null || costPerConv === null ? null : s - lambda * costPerConv,
      };
    })
    .sort((a, b) => FAMILIES.indexOf(a.family) - FAMILIES.indexOf(b.family) || a.rung - b.rung || a.model.localeCompare(b.model));
}

/** The share of 1s among the non-null values; null when none. */
const rate = (xs: (number | null | undefined)[]) => mean(xs.filter((x): x is number => x !== null && x !== undefined).map((x) => (x === 1 ? 1 : 0)));

/** One row per classifier model × prompt version over first ladder decisions the classifier made. */
export function classifierTable(db: DatabaseSync, w: Win) {
  const reflection = latestOutcome(db, "reflection");
  const judge = latestOutcome(db, "judge");
  const groups = new Map<string, LadderFirst[]>();
  for (const f of ladderFirsts(db, w)) {
    if (!f.classifierModel) continue; // cap and rules decisions: no classifier to grade
    const key = `${f.classifierModel}|${f.classifierPrompt ?? ""}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(f);
  }
  return [...groups.values()]
    .map((fs) => ({
      classifierModel: fs[0]!.classifierModel!, classifierPrompt: fs[0]!.classifierPrompt, decisions: fs.length,
      labelOkReflection: rate(fs.map((f) => reflection(f.conversationId)?.label_ok)), labelOkJudge: rate(fs.map((f) => judge(f.conversationId)?.label_ok)),
      steppedByConfidencePct: fs.filter((f) => f.reason.startsWith("low confidence (")).length / fs.length,
    }))
    .sort((a, b) => a.classifierModel.localeCompare(b.classifierModel) || (a.classifierPrompt ?? "").localeCompare(b.classifierPrompt ?? ""));
}

/** Over ladder chats with both a reflection and a judge row: the share whose latest rows agree on task, and on label_ok. */
export function graderAgreement(db: DatabaseSync, w: Win): { conversations: number; agreeTask: number | null; agreeLabel: number | null } {
  const reflection = latestOutcome(db, "reflection");
  const judge = latestOutcome(db, "judge");
  const pairs = ladderFirsts(db, w).map((f) => [reflection(f.conversationId), judge(f.conversationId)] as const).filter(([r, j]) => r && j) as [Graded, Graded][];
  return { conversations: pairs.length, agreeTask: mean(pairs.map(([r, j]) => (r.task === j.task ? 1 : 0))), agreeLabel: mean(pairs.map(([r, j]) => (r.label_ok === j.label_ok ? 1 : 0))) };
}

/** The latest ladder decisions, newest first, with each conversation's latest outcome task from any grader. */
export function recentDecisions(db: DatabaseSync, limit = 50) {
  const task = db.prepare("select task from route_outcomes where conversation_id = ? order by at desc, rowid desc limit 1");
  const rows = db
    .prepare("select at, conversation_id, family, score, rung, pool, model, pick, decided_by from route_decisions where rung is not null order by at desc, rowid desc limit ?")
    .all(limit) as { at: string; conversation_id: string; family: Family; score: number | null; rung: Rung; pool: string | null; model: string; pick: string | null; decided_by: Decider }[];
  return rows.map((r) => ({
    at: r.at, conversationId: r.conversation_id, family: r.family, score: r.score, rung: r.rung, poolSize: r.pool ? (JSON.parse(r.pool) as unknown[]).length : 0,
    model: r.model, pick: r.pick, decidedBy: r.decided_by, latestTask: (task.get(r.conversation_id) as { task: string } | undefined)?.task ?? null,
  }));
}

/** True once any decision row has a rung. */
export const hasLadder = (db: DatabaseSync) => !!db.prepare("select 1 from route_decisions where rung is not null limit 1").get();

/** Jev router §9: what Jev did in the window. `calls`, `failures`, latency, cost and prompt versions cover every call; the other counts only ok ones. */
export type JevSummary = {
  calls: number; failures: number; p50_ms: number; p90_ms: number; cost_usd: number; by_family: Record<string, number>; by_rung: Record<string, number>;
  openers: number; provisional_rebinds: number; upgrades: number; shadow_down: number; new_task_high: number; prompt_versions: string[];
  by_family_rung: { family: string; rung: number; n: number }[]; by_acted: Record<string, number>;
};

/** Null when the window has no judgment. No message text: route_judgments has none. */
export function jevSummary(db: DatabaseSync, w: Win): JevSummary | null {
  const rows = db.prepare("select ok, ms, cost_usd, family, rung, acted, new_task, prompt from route_judgments where at >= ? and at < ?").all(w.fromIso, w.toIso) as
    { ok: number; ms: number; cost_usd: number | null; family: string | null; rung: number | null; acted: string; new_task: number | null; prompt: string }[];
  if (!rows.length) return null;
  const ok = rows.filter((r) => r.ok === 1);
  const count = (key: (r: (typeof ok)[number]) => string | null) => {
    const out: Record<string, number> = {};
    for (const r of ok) { const k = key(r); if (k !== null) out[k] = (out[k] ?? 0) + 1; }
    return out;
  };
  const acted = count((r) => r.acted);
  const cells = new Map<string, { family: string; rung: number; n: number }>();
  for (const r of ok) if (r.family && r.rung !== null) { const k = `${r.family}/${r.rung}`; (cells.get(k) ?? cells.set(k, { family: r.family, rung: r.rung, n: 0 }).get(k)!).n++; }
  const ms = rows.map((r) => r.ms);
  return {
    calls: rows.length, failures: rows.length - ok.length, p50_ms: percentile(ms, 0.5)!, p90_ms: percentile(ms, 0.9)!, cost_usd: rows.reduce((s, r) => s + (r.cost_usd ?? 0), 0),
    by_family: count((r) => r.family), by_rung: count((r) => (r.rung === null ? null : String(r.rung))),
    openers: acted.provisional ?? 0, provisional_rebinds: acted.rebind ?? 0, upgrades: acted.upgrade ?? 0, shadow_down: acted.shadow_down ?? 0,
    new_task_high: ok.filter((r) => (r.new_task ?? 0) >= 0.8).length, prompt_versions: [...new Set(rows.map((r) => r.prompt))].sort(),
    by_family_rung: [...cells.values()].sort((a, b) => a.family.localeCompare(b.family) || a.rung - b.rung), by_acted: acted,
  };
}
