import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Catalog, Format, Resolved } from "./catalog.ts";
import { classify, routeText } from "./classify.ts";
import type { Config } from "./config.ts";
import { spentTodayAll } from "./dashboard/spend.ts";
import type { EventInput } from "./events.ts";
import type { OwnCallDeps } from "./llm.ts";
import type { TypedError } from "./record.ts";
import { correctionOf, nextStronger, rulesTier, stronger, type RouteTier } from "./route-rules.ts";
import { AUTO_ALIAS, BINDING_TTL_MS, bind, latestDecision, recordDecision, route, type RouteDecision, type Routed } from "./router.ts";
import { todayIn } from "./time.ts";
import type { Delta } from "./turns.ts";

/**
 * M11: smart routing of `commons-auto` chats. One state machine per conversation, kept in `conversations.bound_model` and `route_decisions`:
 *
 *   UNBOUND ──first message──▶ BOUND(tier)            tier = cap ? fast : classifier (low-confidence fast → balanced) ?? rules;
 *                                                      model = the tier's first, or (explore share) a peer up to explore_max_ratio x its price
 *   BOUND(tier) ──new person turn──▶ UPGRADED(tier')   once, only upward: a signal (regenerate / correction) → next tier,
 *                                                      else the rules on the new text when they say stronger
 *   UPGRADED ──────────────────────▶ UPGRADED          the router never moves it again
 *   BOUND / UPGRADED ──24 h idle or model gone──▶ UNBOUND
 *
 * Side calls (title, tags, follow-ups) never decide and never bind. Over `daily_cap_usd`: new chats bind fast, no upgrades.
 * Any throw → `route.smart_failed` and today's `route()` (fail open, §5.6).
 */
export type SmartRouted = Routed & { tier?: RouteTier };
export type SmartState = { lastText: Map<string, string>; capDay?: string }; // shortcut: regenerate detection is per process; a restart misses one signal
export type SmartDeps = {
  db: DatabaseSync; catalog: Catalog; config: Config; own: OwnCallDeps; state: SmartState;
  log: (e: TypedError) => void; event?: (e: EventInput) => void; random?: () => number; // tests pin the explore draw
};
export type SmartReq = { body: Record<string, unknown>; format: Format; conversationId: string; now: string; side: boolean; delta: Delta };

export function smartOn(config: Config, chat: boolean, model: string): boolean {
  return chat && model === AUTO_ALIAS && config.routing.smart === true;
}

export async function smartRoute(deps: SmartDeps, req: SmartReq): Promise<SmartRouted> {
  try {
    return await decide(deps, req);
  } catch (e) {
    deps.log({ code: "route.smart_failed", owner: "commons", retry: "never", message: e instanceof Error ? e.message : String(e) });
    return today(deps, req);
  }
}

async function decide(deps: SmartDeps, req: SmartReq): Promise<SmartRouted> {
  const { db, catalog, config } = deps;
  const { format, conversationId, now } = req;
  const routing = config.routing;
  const row = db.prepare("select bound_model, bound_at from conversations where id = ?").get(conversationId) as { bound_model: string | null; bound_at: string | null } | undefined;
  if (!row) throw new Error(`conversation ${conversationId} not found`);
  const live = !!row.bound_model && !!row.bound_at && catalog.has(row.bound_model) && Date.parse(now) - Date.parse(row.bound_at) <= BINDING_TTL_MS;
  const first = (tier: RouteTier) => catalog.ofTier(tier, format)[0];

  // side calls follow a live binding and never bind (Review Focus 1)
  if (req.side) return live ? route(db, catalog, { name: AUTO_ALIAS, format, conversationId, now }) : { resolved: catalog.resolve(AUTO_ALIAS, format), switchedFrom: null };

  const capped = () => routing.daily_cap_usd != null && spentTodayAll(db, config.timezone, new Date(now)) >= routing.daily_cap_usd;
  const text = req.delta.kind === "user_text" ? req.delta.text : undefined;
  const seen = deps.state.lastText;
  const prevHash = seen.get(conversationId);
  const hash = text === undefined ? undefined : createHash("sha256").update(text.trim()).digest("hex");
  if (hash) seen.set(conversationId, hash);

  if (live) {
    const last = latestDecision(db, conversationId);
    const kept = route(db, catalog, { name: AUTO_ALIAS, format, conversationId, now }); // slides the binding
    if (!last || last.model !== row.bound_model) return kept; // bound before M11 or by the alias pick: left as it is
    if (text === undefined) return { ...kept, tier: last.tier }; // a tool loop or continuation: not a new person turn
    const signal = routing.signals !== false ? (prevHash === hash && answered(db, conversationId, now) ? "regenerate" : (correctionOf(text) && `correction: ${correctionOf(text)}`)) : undefined;
    const upgraded = last.decidedBy === "upgrade" || last.decidedBy === "signal";
    // BOUND → UPGRADED: a dissatisfaction signal first (Amendment A §10.2), else the rules (§5.3); UPGRADED never moves again
    let to: { tier: RouteTier; by: "signal" | "upgrade"; reason: string } | undefined;
    if (!upgraded && signal) {
      const next = nextStronger(last.tier);
      if (next && first(next)) to = { tier: next, by: "signal", reason: signal };
    } else if (!upgraded) {
      const r = rulesTier(text, routeText(req.body).hasDocument);
      if (stronger(r.tier, last.tier) && first(r.tier)) to = { tier: r.tier, by: "upgrade", reason: r.reason };
    }
    const over = !!to && capped();
    const won = to && !over ? commit(db, row.bound_model, { conversationId, at: now, tier: to.tier, model: first(to.tier)!.model, decidedBy: to.by, reason: to.reason }) : undefined;
    const moved = !!to && won === first(to.tier)!.model;
    // every signal is an event, upgraded or not: the regret metric reads them (Amendment A §10.3)
    if (signal) deps.event?.({ kind: "route", code: "route.signal", conversationId, json: { kind: signal.startsWith("correction") ? "correction" : "regenerate", bound_tier: last.tier, upgraded: moved } });
    return moved ? { resolved: first(to!.tier)!, switchedFrom: row.bound_model, tier: to!.tier } : { ...kept, tier: last.tier };
  }

  // UNBOUND → BOUND
  const { text: newest, hasDocument } = routeText(req.body);
  const rules = rulesTier(newest, hasDocument);
  let d: Omit<RouteDecision, "conversationId" | "at" | "model">;
  if (capped()) {
    d = { tier: "fast", decidedBy: "cap", reason: `over daily_cap_usd ${routing.daily_cap_usd}` };
    const day = todayIn(config.timezone, new Date(now));
    if (deps.state.capDay !== day) {
      deps.state.capDay = day;
      deps.event?.({ kind: "route", code: "route.cap_reached", conversationId, json: { cap_usd: routing.daily_cap_usd } });
    }
  } else {
    const c = await classify(deps.own, routing, newest);
    if (!c) deps.log({ code: "route.classifier_failed", owner: "commons", retry: "never", message: `classifier ${routing.classifier} gave no tier; rules decided` });
    const min = routing.min_confidence ?? 0.7;
    if (c && c.tier === "fast" && (c.confidence === null || c.confidence < min))
      d = { tier: "balanced", decidedBy: "model", reason: `low confidence (${c.confidence ?? "none"}): ${c.reason}`, confidence: c.confidence, classifierRequestId: c.requestId };
    else if (c && first(c.tier)) d = { tier: c.tier, decidedBy: "model", reason: c.reason, confidence: c.confidence, classifierRequestId: c.requestId };
    else d = { tier: rules.tier, decidedBy: "rules", reason: rules.reason, classifierRequestId: c?.requestId };
  }
  if (!first(d.tier) && d.decidedBy !== "rules" && first(rules.tier)) d = { tier: rules.tier, decidedBy: "rules", reason: rules.reason };
  let target: Resolved | undefined = first(d.tier);
  if (!target) return today(deps, req); // no model for that tier and format: today's pick, no decision row (Review Focus 3)
  const alt = explore(deps, d.tier, format, target);
  if (alt) [target, d] = [alt, { ...d, reason: `explore; ${d.reason}` }];

  const won = commit(db, row.bound_model, { conversationId, at: now, model: target.model, ...d });
  if (won !== target.model) {
    // a parallel first request bound first (Review Focus 2): keep its model and tier
    const winner = latestDecision(db, conversationId);
    return { resolved: { ...catalog.resolve(won, format), requested: AUTO_ALIAS, source: "alias" }, switchedFrom: null, ...(winner ? { tier: winner.tier } : {}) };
  }
  return { resolved: target, switchedFrom: row.bound_model && row.bound_model !== target.model ? row.bound_model : null, tier: d.tier };
}

/**
 * With probability `routing.explore`, another model of the tier for this format, priced, at most `explore_max_ratio` times the tier's first (in + out);
 * undefined otherwise. Spreads new chats over the tier so regret and cost can be compared per model.
 */
function explore(deps: SmartDeps, tier: RouteTier, format: Format, first: Resolved): Resolved | undefined {
  const rate = deps.config.routing.explore ?? 0;
  const draw = deps.random ?? Math.random;
  if (rate <= 0 || draw() >= rate) return undefined;
  const cost = (m: string) => { const p = deps.catalog.price(m); return p?.in === undefined || p.out === undefined ? undefined : p.in + p.out; };
  const base = cost(first.model);
  const cap = base === undefined ? undefined : Math.max(base, 0.01) * (deps.config.routing.explore_max_ratio ?? 5); // a free first model still allows cheap peers
  const pool = deps.catalog.ofTier(tier, format).filter((r) => r.model !== first.model && cap !== undefined && (cost(r.model) ?? Infinity) <= cap);
  return pool.length ? pool[Math.floor(draw() * pool.length)] : undefined;
}

/** The conversation's latest client request finished without error before `now`: a resend while it is still running (a client retry) is not a regenerate. */
function answered(db: DatabaseSync, conversationId: string, now: string): boolean {
  const r = db.prepare("select at, duration_ms, error_json from requests where conversation_id = ? and origin = 'client' order by seq desc limit 1").get(conversationId) as
    | { at: string; duration_ms: number; error_json: string | null }
    | undefined;
  return !!r && r.error_json === null && Date.parse(r.at) + r.duration_ms <= Date.parse(now);
}

/** Bind (compare-and-set from `old`) and record the decision in one transaction, so no binding is left without its decision. Returns the bound model. */
function commit(db: DatabaseSync, old: string | null, d: RouteDecision): string {
  db.exec("begin immediate");
  try {
    const cur = (db.prepare("select bound_model from conversations where id = ?").get(d.conversationId) as { bound_model: string | null } | undefined)?.bound_model ?? null;
    if (cur !== old) {
      db.exec("commit");
      return cur ?? d.model; // a parallel request bound first (even to the same model): its decision stands, no second row
    }
    const won = bind(db, d.conversationId, old, d.model, d.at);
    if (won === d.model) recordDecision(db, d);
    db.exec("commit");
    return won;
  } catch (e) {
    db.exec("rollback");
    throw e;
  }
}

function today(deps: SmartDeps, req: SmartReq): Routed {
  return route(deps.db, deps.catalog, { name: AUTO_ALIAS, format: req.format, conversationId: req.conversationId, now: req.now });
}
