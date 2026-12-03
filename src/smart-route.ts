import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Catalog, Format, Resolved } from "./catalog.ts";
import {
  LADDER_PROMPT_VERSION,
  classify,
  classifyLadder,
  routeText,
} from "./classify.ts";
import type { Config, Family, Rung } from "./config.ts";
import { spentTodayAll } from "./dashboard/spend.ts";
import type { EventInput } from "./events.ts";
import {
  JEV_PROMPT_VERSION,
  jevJudge,
  jevRung,
  jevState,
  type JevAnswer,
} from "./jev.ts";
import type { OwnCallDeps } from "./llm.ts";
import type { TypedError } from "./record.ts";
import {
  correctionOf,
  ladderOfTier,
  nextStronger,
  rulesTier,
  stronger,
  type RouteTier,
} from "./route-rules.ts";
import {
  AUTO_ALIAS,
  BINDING_TTL_MS,
  bind,
  latestDecision,
  recordDecision,
  recordJudgment,
  route,
  setJudgmentActed,
  type Acted,
  type RouteDecision,
  type Routed,
} from "./router.ts";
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
 *
 * Routing ladder (`routing.ladder: true`, §5.3–§5.4), same states, a (family, rung) instead of a tier:
 *
 *   UNBOUND ──first message──▶ BOUND(family, rung)    cap ? chat/1 : classifier family + rungOf(score, confidence) ?? ladderOfTier(rules);
 *                                                      an empty rung steps up to 3; a uniform random model of that pool; all empty → today's route(), no row
 *   BOUND ──new person turn──▶ UPGRADED               once: a signal → rung + 1 in the family, else the rules' (family, rung) when its rung is higher;
 *                                                      no model at or above the target → stays (the signal event says upgraded: false)
 *   A live binding whose latest decision has no rung (an M11 row) keeps the M11 logic above.
 *
 * Jev router (`routing.jev` set; spec §5–§6), same states plus PROVISIONAL; every Jev call is one `route_judgments` row:
 *
 *   UNBOUND ──first message──▶ PROVISIONAL(chat/1)   Jev says opener ≥ opener_p
 *   UNBOUND ──first message──▶ BOUND(family, rung)   cap ? chat/1 : Jev family + jevRung ?? (route.jev_failed) the ladder classifier ?? the rules
 *   PROVISIONAL ──new person turn──▶ BOUND           Jev judges it as a first message: still an opener → stays; else a rebind at any rung (not an upgrade)
 *   BOUND ──new person turn──▶ UPGRADED              once: a signal first; else (turn_checks) Jev's rung when higher, lower = shadow_down (stays);
 *                                                     Jev failing → the rules, as above. Already upgraded → no Jev call
 *   Every pool borrows the same rung of another family (chat, deep, code) before stepping up, leaves out broken models, and prefers cheaper ones.
 */
export type SmartRouted = Routed & {
  tier?: RouteTier;
  rung?: Rung;
  family?: Family;
};
export type SmartState = { lastText: Map<string, string>; capDay?: string }; // shortcut: regenerate detection is per process; a restart misses one signal
export type SmartDeps = {
  db: DatabaseSync;
  catalog: Catalog;
  config: Config;
  own: OwnCallDeps;
  state: SmartState;
  log: (e: TypedError) => void;
  event?: (e: EventInput) => void;
  random?: () => number; // tests pin the explore draw
};
export type SmartReq = {
  body: Record<string, unknown>;
  format: Format;
  conversationId: string;
  now: string;
  side: boolean;
  delta: Delta;
};

export function smartOn(config: Config, chat: boolean, model: string): boolean {
  return chat && model === AUTO_ALIAS && config.routing.smart === true;
}

export async function smartRoute(
  deps: SmartDeps,
  req: SmartReq,
): Promise<SmartRouted> {
  try {
    return await decide(deps, req);
  } catch (e) {
    deps.log({
      code: "route.smart_failed",
      owner: "commons",
      retry: "never",
      message: e instanceof Error ? e.message : String(e),
    });
    return today(deps, req);
  }
}

async function decide(deps: SmartDeps, req: SmartReq): Promise<SmartRouted> {
  const { db, catalog, config } = deps;
  const { format, conversationId, now } = req;
  const routing = config.routing;
  const row = db
    .prepare("select bound_model, bound_at from conversations where id = ?")
    .get(conversationId) as
    | { bound_model: string | null; bound_at: string | null }
    | undefined;
  if (!row) throw new Error(`conversation ${conversationId} not found`);
  const live =
    !!row.bound_model &&
    !!row.bound_at &&
    catalog.has(row.bound_model) &&
    Date.parse(now) - Date.parse(row.bound_at) <= BINDING_TTL_MS;
  const first = (tier: RouteTier) => catalog.ofTier(tier, format)[0];

  // side calls follow a live binding and never bind (Review Focus 1)
  if (req.side)
    return live
      ? route(db, catalog, { name: AUTO_ALIAS, format, conversationId, now })
      : { resolved: catalog.resolve(AUTO_ALIAS, format), switchedFrom: null };

  const capped = () =>
    routing.daily_cap_usd != null &&
    spentTodayAll(db, config.timezone, new Date(now), catalog) >= routing.daily_cap_usd;
  const text = req.delta.kind === "user_text" ? req.delta.text : undefined;
  const seen = deps.state.lastText;
  const prevHash = seen.get(conversationId);
  const hash =
    text === undefined
      ? undefined
      : createHash("sha256").update(text.trim()).digest("hex");
  if (hash) seen.set(conversationId, hash);

  if (routing.ladder) {
    const laddered = await decideLadder(deps, req, row, live, {
      text,
      repeat: !!hash && prevHash === hash,
      capped,
    });
    if (laddered) return laddered; // undefined: a chat bound by M11 or by the alias pick keeps the M11 logic below
  }

  if (live) {
    const last = latestDecision(db, conversationId);
    const kept = route(db, catalog, {
      name: AUTO_ALIAS,
      format,
      conversationId,
      now,
    }); // slides the binding
    if (!last || last.model !== row.bound_model) return kept; // bound before M11 or by the alias pick: left as it is
    if (text === undefined) return { ...kept, tier: last.tier }; // a tool loop or continuation: not a new person turn
    const signal =
      routing.signals !== false
        ? prevHash === hash && answered(db, conversationId, now)
          ? "regenerate"
          : correctionOf(text) && `correction: ${correctionOf(text)}`
        : undefined;
    const upgraded =
      last.decidedBy === "upgrade" || last.decidedBy === "signal";
    // BOUND → UPGRADED: a dissatisfaction signal first (Amendment A §10.2), else the rules (§5.3); UPGRADED never moves again
    let to:
      | { tier: RouteTier; by: "signal" | "upgrade"; reason: string }
      | undefined;
    if (!upgraded && signal) {
      const next = nextStronger(last.tier);
      if (next && first(next))
        to = { tier: next, by: "signal", reason: signal };
    } else if (!upgraded) {
      const r = rulesTier(text, routeText(req.body).hasDocument);
      if (stronger(r.tier, last.tier) && first(r.tier))
        to = { tier: r.tier, by: "upgrade", reason: r.reason };
    }
    const over = !!to && capped();
    const won =
      to && !over
        ? commit(db, row.bound_model, {
            conversationId,
            at: now,
            tier: to.tier,
            model: first(to.tier)!.model,
            decidedBy: to.by,
            reason: to.reason,
          })
        : undefined;
    const moved = !!to && won === first(to.tier)!.model;
    // every signal is an event, upgraded or not: the regret metric reads them (Amendment A §10.3)
    if (signal)
      deps.event?.({
        kind: "route",
        code: "route.signal",
        conversationId,
        json: {
          kind: signal.startsWith("correction") ? "correction" : "regenerate",
          bound_tier: last.tier,
          upgraded: moved,
        },
      });
    return moved
      ? {
          resolved: first(to!.tier)!,
          switchedFrom: row.bound_model,
          tier: to!.tier,
        }
      : { ...kept, tier: last.tier };
  }

  // UNBOUND → BOUND
  const { text: newest, hasDocument } = routeText(req.body);
  const rules = rulesTier(newest, hasDocument);
  let d: Omit<RouteDecision, "conversationId" | "at" | "model">;
  if (capped()) {
    d = {
      tier: "fast",
      decidedBy: "cap",
      reason: `over daily_cap_usd ${routing.daily_cap_usd}`,
    };
    const day = todayIn(config.timezone, new Date(now));
    if (deps.state.capDay !== day) {
      deps.state.capDay = day;
      deps.event?.({
        kind: "route",
        code: "route.cap_reached",
        conversationId,
        json: { cap_usd: routing.daily_cap_usd },
      });
    }
  } else {
    const c = await classify(deps.own, routing, newest);
    if (!c)
      deps.log({
        code: "route.classifier_failed",
        owner: "commons",
        retry: "never",
        message: `classifier ${routing.classifier} gave no tier; rules decided`,
      });
    const min = routing.min_confidence ?? 0.7;
    if (c && c.tier === "fast" && (c.confidence === null || c.confidence < min))
      d = {
        tier: "balanced",
        decidedBy: "model",
        reason: `low confidence (${c.confidence ?? "none"}): ${c.reason}`,
        confidence: c.confidence,
        classifierRequestId: c.requestId,
      };
    else if (c && first(c.tier))
      d = {
        tier: c.tier,
        decidedBy: "model",
        reason: c.reason,
        confidence: c.confidence,
        classifierRequestId: c.requestId,
      };
    else
      d = {
        tier: rules.tier,
        decidedBy: "rules",
        reason: rules.reason,
        classifierRequestId: c?.requestId,
      };
  }
  if (!first(d.tier) && d.decidedBy !== "rules" && first(rules.tier))
    d = { tier: rules.tier, decidedBy: "rules", reason: rules.reason };
  let target: Resolved | undefined = first(d.tier);
  if (!target) return today(deps, req); // no model for that tier and format: today's pick, no decision row (Review Focus 3)
  const alt = explore(deps, d.tier, format, target);
  if (alt) [target, d] = [alt, { ...d, reason: `explore; ${d.reason}` }];

  const won = commit(db, row.bound_model, {
    conversationId,
    at: now,
    model: target.model,
    ...d,
  });
  if (won !== target.model) {
    // a parallel first request bound first (Review Focus 2): keep its model and tier
    const winner = latestDecision(db, conversationId);
    return {
      resolved: {
        ...catalog.resolve(won, format),
        requested: AUTO_ALIAS,
        source: "alias",
      },
      switchedFrom: null,
      ...(winner ? { tier: winner.tier } : {}),
    };
  }
  return {
    resolved: target,
    switchedFrom:
      row.bound_model && row.bound_model !== target.model
        ? row.bound_model
        : null,
    tier: d.tier,
  };
}

/** Routing ladder §5.3.2, amended 2026-11-29 (deep follows its score too: "deep → 3" sent a complexity-4 comparison to the expensive pool): 1–2 → 1, 3–4 → 2, 5 → 3; then +1 (capped at 3) when confidence is missing or below `min`. */
export function rungOf(
  _family: Family,
  score: number,
  confidence: number | null,
  min: number,
): Rung {
  const rung = score <= 2 ? 1 : score <= 4 ? 2 : 3;
  return (
    confidence === null || confidence < min ? Math.min(rung + 1, 3) : rung
  ) as Rung;
}

const FAMILIES: Family[] = ["chat", "deep", "code"]; // Jev router §6 amendment A: the borrowing order

/**
 * Routing ladder §5.3.3: the family's models on the first non-empty rung from `rung` up to 3, for this format; an empty pool when none.
 * Jev router §6 (`opts`, only with routing.jev): `borrow` tries the same rung of the other families (chat, deep, code) before stepping up;
 * `broken` models are left out, unless that empties every rung: then the same walk with them.
 */
export function ladderPool(
  catalog: Catalog,
  family: Family,
  rung: Rung,
  format: Format,
  opts?: { borrow?: boolean; broken?: Set<string> },
): { pool: Resolved[]; rung: Rung; stepped: boolean; borrowed: boolean } {
  const walk = (broken: Set<string>) => {
    const families = opts?.borrow
      ? [family, ...FAMILIES.filter((f) => f !== family)]
      : [family];
    for (let r = rung; r <= 3; r++)
      for (const f of families) {
        const pool = catalog
          .onRung(f, r as Rung, format)
          .filter((m) => !broken.has(m.model));
        if (pool.length)
          return {
            pool,
            rung: r as Rung,
            stepped: r !== rung,
            borrowed: f !== family,
          };
      }
    return undefined;
  };
  return (
    walk(opts?.broken ?? new Set()) ??
    (opts?.broken?.size ? walk(new Set()) : undefined) ?? {
      pool: [],
      rung,
      stepped: false,
      borrowed: false,
    }
  );
}

/**
 * Jev router §6: models with ≥ 2 client errors marked retry never (a 4xx) in the 24 h before `now`, and no client success after the latest one.
 * `+origin` keeps the planner off requests_metrics (origin first, a scan of every client row) so both halves are a range on `at` in requests_window.
 */
export function brokenModels(db: DatabaseSync, now: string): Set<string> {
  const since = new Date(Date.parse(now) - 24 * 3600_000).toISOString();
  const rows = db
    .prepare(
      `with errs as (select served_model m, count(*) n, max(at) last from requests
         where +origin = 'client' and at > ? and at <= ? and json_extract(error_json, '$.retry') = 'never' group by served_model)
       select m from errs where n >= 2 and not exists (select 1 from requests s where +s.origin = 'client' and s.served_model = errs.m and s.error_json is null and s.at > errs.last)`,
    )
    .all(since, now) as { m: string }[];
  return new Set(rows.map((r) => r.m));
}

/**
 * Jev router §6: with the first draw below `explore`, uniform (a second draw), so every model keeps getting data; else one draw over 1 / (in + out),
 * a free model counted as 0.01 and an unpriced one at the pool's smallest priced weight (1 when none is priced).
 */
export function pickWeighted(
  pool: Resolved[],
  price: (m: string) => { in?: number; out?: number } | undefined,
  draw: () => number,
  explore: number,
): { model: Resolved; weighting: "uniform" | "price" } {
  if (draw() < explore)
    return {
      model: pool[Math.floor(draw() * pool.length)]!,
      weighting: "uniform",
    };
  const priced = pool.map((r) => {
    const p = price(r.model);
    return p?.in === undefined || p.out === undefined
      ? undefined
      : 1 / Math.max(p.in + p.out, 0.01);
  });
  const known = priced.filter((w): w is number => w !== undefined);
  const floor = known.length ? Math.min(...known) : 1;
  const weights = priced.map((w) => w ?? floor);
  let x = draw() * weights.reduce((s, w) => s + w, 0);
  const i = weights.findIndex((w) => (x -= w) < 0);
  return { model: pool[i === -1 ? pool.length - 1 : i]!, weighting: "price" };
}

/** §6.2: the nearest M11 tier, still written so the M11 tables and the fallback tier keep working. */
const tierOf = (family: Family, rung: Rung): RouteTier =>
  rung === 1
    ? "fast"
    : rung === 2
      ? family === "code"
        ? "code"
        : "balanced"
      : "deep";

type Ladder = { family: Family; rung: Rung };
type Judged = (
  | { ok: true; answer: JevAnswer; rung: Rung; why: string }
  | { ok: false }
) & { id: string };
type Turn = {
  text: string | undefined;
  repeat: boolean;
  capped: () => boolean;
};

/** Counts tool result messages/blocks that occurred AFTER the newest user text message in the current turn. */
export function currentTurnToolRounds(
  body: Record<string, unknown>,
  format: Format,
): number {
  const msgs = (Array.isArray(body.messages) ? body.messages : []) as {
    role?: string;
    content?: unknown;
  }[];
  let lastUserIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.role !== "user") continue;
    const isToolOnly =
      Array.isArray(m.content) &&
      m.content.length > 0 &&
      m.content.every((b: { type?: string }) => b?.type === "tool_result");
    if (!isToolOnly) {
      lastUserIdx = i;
      break;
    }
  }
  // a round = one assistant turn that asks for tools, however many calls it batches
  let rounds = 0;
  for (let i = lastUserIdx + 1; i < msgs.length; i++) {
    const m = msgs[i] as { role?: string; tool_calls?: unknown; content?: unknown };
    if (m?.role !== "assistant") continue;
    if (
      format === "openai"
        ? Array.isArray(m.tool_calls) && m.tool_calls.length > 0
        : Array.isArray(m.content) &&
          m.content.some((b: { type?: string }) => b?.type === "tool_use")
    )
      rounds++;
  }
  return rounds;
}

/**
 * The ladder's decision for a new or live chat (§5.3–§5.4). Undefined hands the request back to the M11 path: a live binding whose latest decision
 * is not a ladder one (bound by M11, or by the alias pick). An empty pool on a first message → today's route() and no decision row.
 */
async function decideLadder(
  deps: SmartDeps,
  req: SmartReq,
  row: { bound_model: string | null },
  live: boolean,
  turn: Turn,
): Promise<SmartRouted | undefined> {
  const { db, catalog, config } = deps;
  const { format, conversationId, now } = req;
  const routing = config.routing;
  const draw = deps.random ?? Math.random;
  const jev = routing.jev;
  /** One Jev call, stored before any commit (acted none or failed; the caller corrects it); a failure is a route.jev_failed event. */
  const judge = async (
    kind: "first" | "turn",
    boundRung: Rung | null,
  ): Promise<Judged> => {
    const first = kind === "first";
    const result = await jevJudge(jev!, jevState(req.body, jev!, first), first);
    const policy = result.ok ? jevRung(result.answer, jev!) : undefined;
    const acted: Acted = result.ok ? "none" : "failed";
    const id = recordJudgment(db, {
      conversationId,
      at: now,
      kind,
      result,
      rung: policy?.rung ?? null,
      boundRung,
      acted,
    });
    if (!result.ok) {
      deps.event?.({
        kind: "route",
        code: "route.jev_failed",
        conversationId,
        json: { error: result.error, kind },
      });
      return { ok: false, id };
    }
    return {
      ok: true,
      id,
      answer: result.answer,
      rung: policy!.rung,
      why: policy!.why,
    };
  };
  const jevFields = (j: Judged & { ok: true }) => ({
    confidence: j.answer.confidence,
    score: Math.round(j.answer.score),
    classifierModel: j.answer.model,
    classifierPrompt: JEV_PROMPT_VERSION,
    judgmentId: j.id,
  });
  const mine = (judgmentId: string) =>
    latestDecision(db, conversationId)?.judgmentId === judgmentId; // commit returns the bound model even when a parallel request bound it
  let broken: Set<string> | undefined; // Jev router §6: read once per decision, and only with routing.jev
  const pickIn = (to: Ladder) => {
    const p = jev
      ? ladderPool(catalog, to.family, to.rung, format, {
          borrow: true,
          broken: (broken ??= brokenModels(db, now)),
        })
      : ladderPool(catalog, to.family, to.rung, format);
    if (!p.pool.length) return undefined;
    const w = jev
      ? pickWeighted(
          p.pool,
          (m) => catalog.price(m),
          draw,
          routing.explore ?? 0,
        )
      : undefined;
    const model = w ? w.model : p.pool[Math.floor(draw() * p.pool.length)]!;
    const how = p.stepped
      ? ("stepped_up" as const)
      : p.pool.length === 1
        ? ("only" as const)
        : ("random" as const);
    return {
      model,
      rung: p.rung,
      names: p.pool.map((r) => r.model),
      how,
      ...(w ? { weighting: w.weighting, borrowed: p.borrowed } : {}),
    };
  };

  if (live) {
    const last = latestDecision(db, conversationId);
    if (
      !last ||
      last.model !== row.bound_model ||
      last.rung === undefined ||
      !last.family
    )
      return undefined;
    const kept = route(db, catalog, {
      name: AUTO_ALIAS,
      format,
      conversationId,
      now,
    }); // slides the binding
    const here = { tier: last.tier, family: last.family, rung: last.rung };
    const text = turn.text;
    if (text === undefined) {
      // Step-aware routing: offload intermediate tool rounds to a fast worker without overwriting the conversation's binding
      const maxRounds = routing.max_tool_rounds ?? 6;
      const rounds = currentTurnToolRounds(req.body, format);
      if (
        req.delta.kind === "tool_results" &&
        rounds < maxRounds &&
        routing.tool_worker &&
        catalog.has(routing.tool_worker)
      ) {
        try {
          const worker = catalog.resolve(routing.tool_worker, format);
          if (!(format === "openai" && worker.provider.kind === "anthropic")) {
            return {
              resolved: { ...worker, requested: AUTO_ALIAS },
              switchedFrom: row.bound_model,
              ...here,
            };
          }
        } catch {
          // fail open to bound model
        }
      }
      return { ...kept, ...here };
    }
    const pj =
      jev && last.provisional && !turn.capped()
        ? await judge("first", last.rung)
        : undefined; // over the cap: the bound path, whose cap guards block any move
    const jevFailed = pj?.ok === false; // a provisional re-judge that failed: the normal bound path below (signal, rules), without a second Jev call
    if (pj?.ok) {
      // PROVISIONAL (an opener's chat/1) → BOUND: the next person turn is judged as a first message; a rebind at any rung, not an upgrade (§5.3 step 1)
      const j = pj;
      if (j.answer.opener >= jev!.opener_p) return { ...kept, ...here }; // still an opener (acted none): stays provisional
      const target = pickIn({ family: j.answer.family, rung: j.rung });
      if (!target || turn.capped()) return { ...kept, ...here };
      const d: RouteDecision = {
        ...jevFields(j),
        conversationId,
        at: now,
        tier: tierOf(j.answer.family, target.rung),
        model: target.model.model,
        decidedBy: "model",
        reason: `rebind; jev: ${j.why}`,
        family: j.answer.family,
        rung: target.rung,
        pool: target.names,
        pick: target.how,
        weighting: target.weighting,
        borrowed: target.borrowed,
        provisional: false,
      };
      const moved = commit(db, row.bound_model, d) === d.model && mine(j.id);
      setJudgmentActed(db, j.id, moved ? "rebind" : "none");
      return moved
        ? {
            resolved: target.model,
            switchedFrom: row.bound_model !== d.model ? row.bound_model : null,
            tier: d.tier,
            family: d.family,
            rung: d.rung,
          }
        : { ...kept, ...here };
    }
    const signal =
      routing.signals !== false
        ? turn.repeat && answered(db, conversationId, now)
          ? "regenerate"
          : correctionOf(text) && `correction: ${correctionOf(text)}`
        : undefined;
    const upgraded =
      last.decidedBy === "upgrade" || last.decidedBy === "signal";
    // BOUND → UPGRADED, once and only upward: a signal → rung + 1 in the family; else (routing.jev) Jev's (family, rung) when its rung is higher,
    // Jev failing → the rules; else the rules' (family, rung) when that rung is higher
    let to: (Ladder & { by: "signal" | "upgrade"; reason: string }) | undefined;
    let checked: Judged | undefined;
    if (!upgraded && signal) {
      if (last.rung < 3)
        to = {
          family: last.family,
          rung: (last.rung + 1) as Rung,
          by: "signal",
          reason: signal,
        };
    } else if (!upgraded) {
      checked =
        jev?.turn_checks && !jevFailed && !turn.capped()
          ? await judge("turn", last.rung)
          : undefined; // over the cap no move can happen
      if (checked?.ok) {
        if (checked.rung > last.rung)
          to = {
            family: checked.answer.family,
            rung: checked.rung,
            by: "upgrade",
            reason: `jev: ${checked.why}`,
          };
        else
          setJudgmentActed(
            db,
            checked.id,
            checked.rung < last.rung ? "shadow_down" : "none",
          ); // shadow: computed and shown, never acted on (§2)
      } else {
        const r = rulesTier(text, routeText(req.body).hasDocument);
        const l = ladderOfTier(r.tier);
        if (l.rung > last.rung) to = { ...l, by: "upgrade", reason: r.reason };
      }
    }
    const target = to && pickIn(to);
    const d: RouteDecision | undefined =
      to && target && !turn.capped()
        ? {
            conversationId,
            at: now,
            tier: tierOf(to.family, target.rung),
            model: target.model.model,
            decidedBy: to.by,
            reason: to.reason,
            family: to.family,
            score: null,
            rung: target.rung,
            pool: target.names,
            pick: target.how,
            weighting: target.weighting,
            borrowed: target.borrowed,
            ...(checked?.ok && to.by === "upgrade"
              ? { judgmentId: checked.id }
              : {}),
          }
        : undefined;
    const moved = !!d && commit(db, row.bound_model, d) === d.model;
    if (checked?.ok && checked.rung > last.rung)
      setJudgmentActed(db, checked.id, moved ? "upgrade" : "none"); // none: the cap or no model blocked it
    // every signal is an event, upgraded or not (Amendment A §10.3), same shape as M11
    if (signal)
      deps.event?.({
        kind: "route",
        code: "route.signal",
        conversationId,
        json: {
          kind: signal.startsWith("correction") ? "correction" : "regenerate",
          bound_tier: last.tier,
          upgraded: moved,
        },
      });
    return moved
      ? {
          resolved: target!.model,
          switchedFrom: row.bound_model,
          tier: d!.tier,
          family: d!.family,
          rung: d!.rung,
        }
      : { ...kept, ...here };
  }

  // UNBOUND → BOUND
  const { text: newest, hasDocument } = routeText(req.body);
  let at: Ladder &
    Pick<
      RouteDecision,
      | "decidedBy"
      | "reason"
      | "confidence"
      | "classifierRequestId"
      | "classifierModel"
      | "classifierPrompt"
      | "score"
      | "judgmentId"
      | "provisional"
    >;
  let judged: (Judged & { ok: true }) | undefined;
  if (turn.capped()) {
    at = {
      family: "chat",
      rung: 1,
      decidedBy: "cap",
      reason: `over daily_cap_usd ${routing.daily_cap_usd}`,
      score: null,
    }; // never the rules' family: their deep is rung 3
    const day = todayIn(config.timezone, new Date(now));
    if (deps.state.capDay !== day) {
      deps.state.capDay = day;
      deps.event?.({
        kind: "route",
        code: "route.cap_reached",
        conversationId,
        json: { cap_usd: routing.daily_cap_usd },
      });
    }
  } else if (
    jev &&
    (judged = await judge("first", null).then((j) => (j.ok ? j : undefined)))
  ) {
    // Jev first (§5.2): an opener binds a provisional chat/1; otherwise Jev's family at jevRung's rung. A failure falls through to the classifier below
    const j = judged;
    at =
      j.answer.opener >= jev.opener_p
        ? {
            ...jevFields(j),
            family: "chat",
            rung: 1,
            decidedBy: "model",
            reason: `opener (${j.answer.opener.toFixed(2)})`,
            provisional: true,
          }
        : {
            ...jevFields(j),
            family: j.answer.family,
            rung: j.rung,
            decidedBy: "model",
            reason: `jev: ${j.why}`,
            provisional: false,
          };
  } else {
    const c = await classifyLadder(deps.own, routing, newest);
    if (c) {
      const min = routing.min_confidence ?? 0.7;
      const rung = rungOf(c.family, c.score, c.confidence, min);
      const low = rung > rungOf(c.family, c.score, 1, min); // the confidence bump raised the rung (not at rung 3 already)
      at = {
        family: c.family,
        rung,
        decidedBy: "model",
        reason: low
          ? `low confidence (${c.confidence ?? "none"}): ${c.reason}`
          : c.reason,
        confidence: c.confidence,
        score: c.score,
        classifierRequestId: c.requestId,
        classifierModel: routing.classifier ?? "deepseek/deepseek-v4-flash",
        classifierPrompt: LADDER_PROMPT_VERSION,
      };
    } else {
      deps.log({
        code: "route.classifier_failed",
        owner: "commons",
        retry: "never",
        message: `classifier ${routing.classifier} gave no family or score; rules decided`,
      });
      const r = rulesTier(newest, hasDocument);
      at = {
        ...ladderOfTier(r.tier),
        decidedBy: "rules",
        reason: r.reason,
        score: null,
      };
    }
  }
  const target = pickIn(at);
  if (!target) return today(deps, req); // no model of the family on or above that rung for this format: today's pick, no decision row (Review Focus 1)
  const d: RouteDecision = {
    ...at,
    conversationId,
    at: now,
    tier: tierOf(at.family, target.rung),
    model: target.model.model,
    rung: target.rung,
    pool: target.names,
    pick: target.how,
    weighting: target.weighting,
    borrowed: target.borrowed,
  };
  const won = commit(db, row.bound_model, d);
  if (judged)
    setJudgmentActed(
      db,
      judged.id,
      !mine(judged.id) ? "none" : at.provisional ? "provisional" : "bind",
    ); // the loser of a parallel first request: none
  if (won !== d.model) {
    // a parallel first request bound first: keep its model and its decision
    const winner = latestDecision(db, conversationId);
    return {
      resolved: {
        ...catalog.resolve(won, format),
        requested: AUTO_ALIAS,
        source: "alias",
      },
      switchedFrom: null,
      ...(winner
        ? {
            tier: winner.tier,
            ...(winner.rung
              ? { rung: winner.rung, family: winner.family }
              : {}),
          }
        : {}),
    };
  }
  return {
    resolved: target.model,
    switchedFrom:
      row.bound_model && row.bound_model !== d.model ? row.bound_model : null,
    tier: d.tier,
    family: at.family,
    rung: target.rung,
  };
}

/**
 * With probability `routing.explore`, another model of the tier for this format, priced, at most `explore_max_ratio` times the tier's first (in + out);
 * undefined otherwise. Spreads new chats over the tier so regret and cost can be compared per model.
 */
function explore(
  deps: SmartDeps,
  tier: RouteTier,
  format: Format,
  first: Resolved,
): Resolved | undefined {
  const rate = deps.config.routing.explore ?? 0;
  const draw = deps.random ?? Math.random;
  if (rate <= 0 || draw() >= rate) return undefined;
  const cost = (m: string) => {
    const p = deps.catalog.price(m);
    return p?.in === undefined || p.out === undefined
      ? undefined
      : p.in + p.out;
  };
  const base = cost(first.model);
  const cap =
    base === undefined
      ? undefined
      : Math.max(base, 0.01) * (deps.config.routing.explore_max_ratio ?? 5); // a free first model still allows cheap peers
  const pool = deps.catalog
    .ofTier(tier, format)
    .filter(
      (r) =>
        r.model !== first.model &&
        cap !== undefined &&
        (cost(r.model) ?? Infinity) <= cap,
    );
  return pool.length ? pool[Math.floor(draw() * pool.length)] : undefined;
}

/** The conversation's latest client request finished without error before `now`: a resend while it is still running (a client retry) is not a regenerate. */
function answered(
  db: DatabaseSync,
  conversationId: string,
  now: string,
): boolean {
  const r = db
    .prepare(
      "select at, duration_ms, error_json from requests where conversation_id = ? and origin = 'client' order by seq desc limit 1",
    )
    .get(conversationId) as
    | { at: string; duration_ms: number; error_json: string | null }
    | undefined;
  return (
    !!r &&
    r.error_json === null &&
    Date.parse(r.at) + r.duration_ms <= Date.parse(now)
  );
}

/** Bind (compare-and-set from `old`) and record the decision in one transaction, so no binding is left without its decision. Returns the bound model. */
function commit(
  db: DatabaseSync,
  old: string | null,
  d: RouteDecision,
): string {
  db.exec("begin immediate");
  try {
    const cur =
      (
        db
          .prepare("select bound_model from conversations where id = ?")
          .get(d.conversationId) as { bound_model: string | null } | undefined
      )?.bound_model ?? null;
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
  return route(deps.db, deps.catalog, {
    name: AUTO_ALIAS,
    format: req.format,
    conversationId: req.conversationId,
    now: req.now,
  });
}
