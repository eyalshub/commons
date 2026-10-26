import { REQUEST_EMBED_MS, type ContextDeps } from "../context.ts";
import { embed, type OwnCallDeps } from "../llm.ts";
import { makeJudge, type Judge } from "../memory/save.ts";
import type { EmbedOf } from "../memory/search.ts";
import type { TypedError } from "../record.ts";
import { todayIn } from "../time.ts";
import type { DashboardDeps } from "./http.ts";
import { checkSpend, DASHBOARD_CONVERSATION, DASHBOARD_PURPOSE, embedUsd } from "./spend.ts";

/** One call a spending action may make, estimated before it (D5, §10.7): what the estimate route shows and spendRefusal sums. */
export type Part = { call: "embedding" | "judge" | "reflection" | "completion"; model: string; input_tokens: number; output_tokens: number; usd: number | null };
/** Input tokens as the estimates count them: 3 characters a token, rounded up. */
export const tokens = (chars: number) => Math.ceil(chars / 3);

/** A model call's TypedError as an `error` event of this serve run (the dashboard has no stderr of its own). */
export const logOf = (deps: DashboardDeps) => (e: TypedError) =>
  deps.event({ kind: "error", code: e.code, owner: e.owner, retry: e.retry, ...(e.message ? { message: e.message } : {}) });

export const todayOf = (deps: DashboardDeps) => () => todayIn(deps.config.timezone);

/**
 * The dashboard's own-call deps (§10.7): recorded in cv_dashboard, or in the conversation the call serves with its purpose prefixed
 * "dashboard." (compare, eval arms, reflection); either way spentToday counts them.
 */
export function ownCalls(deps: DashboardDeps, conversationId = DASHBOARD_CONVERSATION): OwnCallDeps {
  return { catalog: deps.catalog, store: deps.store, conversationId, log: logOf(deps), ...(conversationId === DASHBOARD_CONVERSATION ? {} : { purposePrefix: DASHBOARD_PURPOSE }) };
}

/** The configured embedder when its provider has a key (as the CLI decides), recorded in cv_dashboard; null means keyword search. */
export function embedder(deps: DashboardDeps, timeoutMs: number): EmbedOf {
  const e = deps.config.memory.embedding;
  return e && deps.config.providers[e.provider]?.key ? (text) => embed(ownCalls(deps), { ...e, text, timeoutMs }) : null;
}

/** The embedding an action makes on `chars` characters, when an embedder is configured (else none: keyword search). */
export function embedParts(deps: DashboardDeps, chars: number): Part[] {
  const e = deps.config.memory.embedding;
  return e && embedder(deps, 0) ? [{ call: "embedding", model: e.model, input_tokens: tokens(chars), output_tokens: 0, usd: embedUsd(deps.catalog, e.model, chars) }] : [];
}

/** The judge model when its provider has a key, else silent (as the CLI decides). */
export function judgeOf(deps: DashboardDeps): Judge {
  const model = deps.config.memory.judge_model;
  const provider = deps.config.models.find((m) => m.name === model)?.provider;
  return provider && deps.config.providers[provider]?.key ? makeJudge(ownCalls(deps), model, todayOf(deps)) : async () => null;
}

/** The request path's context deps (limit, 300 ms budget, REQUEST_EMBED_MS) over the server's memory store, for preview and eval. */
export function contextDeps(deps: DashboardDeps): ContextDeps {
  return { db: deps.db, store: deps.memory, embedOf: embedder(deps, REQUEST_EMBED_MS), limit: deps.config.memory.inject_limit, budgetBytes: deps.config.memory.inject_budget_bytes, timeoutMs: 300, today: todayOf(deps), log: logOf(deps) };
}

/**
 * D5, §10.7, before any call: why the action is refused, or null. A part with no estimate (a completion on a model with no in and out price)
 * refuses the action, so no dashboard call is ever counted as $0 for want of a price.
 */
export function spendRefusal(deps: DashboardDeps, parts: Pick<Part, "model" | "usd">[]): string | null {
  const unpriced = parts.find((p) => p.usd === null);
  if (unpriced) return `no price for ${unpriced.model}: a dashboard action needs a priced model to stay under dashboard.daily_spend_cap_usd`;
  const estimate = parts.reduce((s, p) => s + p.usd!, 0);
  const check = checkSpend(deps.db, deps.config, estimate);
  return check.ok ? null : `dashboard.daily_spend_cap_usd: $${check.spent.toFixed(4)} spent today of $${check.cap}; this action needs about $${estimate.toFixed(4)}`;
}
