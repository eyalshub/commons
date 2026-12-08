import type { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import type { Catalog, Format, Resolved } from "./catalog.ts";
import type { Family, Rung } from "./config.ts";
import { JEV_PROMPT_VERSION, type JevResult } from "./jev.ts";
import type { RouteTier } from "./route-rules.ts";

export const AUTO_ALIAS = "commons-auto";
export const BINDING_TTL_MS = 86_400_000;
export type Routed = { resolved: Resolved; switchedFrom: string | null };

/**
 * OpenClaw Stage B1.5: the user asks for the read agent in their own last message, with the tag `@read` (a word of its
 * own, any case) or a `/projects/` path. Only that message routes there; the write agent is never chosen this way.
 */
export function readAgentAsked(body: Record<string, unknown>): boolean {
  const messages = Array.isArray(body.messages) ? (body.messages as { role?: string; content?: unknown }[]) : [];
  const last = [...messages].reverse().find((m) => m?.role === "user");
  const content = last?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text: unknown }).text) : "")).join(" ") : "";
  return /(^|\s)@read\b/i.test(text) || text.includes("/projects/");
}

/** Compare-and-set of the conversation's binding: it changes only while bound_model is still `old`. Returns the bound model read back. */
export function bind(db: DatabaseSync, conversationId: string, old: string | null, model: string, now: string): string {
  db.prepare("update conversations set bound_model = ?, bound_at = ? where id = ? and bound_model is ?").run(model, now, conversationId, old);
  const row = db.prepare("select bound_model from conversations where id = ?").get(conversationId) as { bound_model: string | null } | undefined;
  if (!row) throw new Error(`conversation ${conversationId} not found`);
  return row.bound_model ?? model;
}

/** Answers that mean the bound model cannot serve this conversation (rejects the request shape, no key or credit, gone); unlike 429 and 5xx they do not pass. */
export const UNBIND_STATUSES: ReadonlySet<number> = new Set([400, 401, 402, 403, 404]);

/**
 * Drops the conversation's binding when `model`, the one that just failed, is still the bound model and `status` is in
 * UNBIND_STATUSES, so the next request picks again instead of failing for the rest of BINDING_TTL_MS. True when it dropped it.
 */
export function unbindFailed(db: DatabaseSync, conversationId: string, model: string, status: number): boolean {
  if (!UNBIND_STATUSES.has(status)) return false;
  const r = db.prepare("update conversations set bound_model = null, bound_at = null where id = ? and bound_model = ?").run(conversationId, model);
  return Number(r.changes) > 0;
}

/**
 * `commons-auto` keeps the conversation on its bound model while that model is in the catalog and the binding was used
 * within BINDING_TTL_MS (each use slides it); otherwise it binds the alias's pick. Every other name resolves statelessly.
 */
export function route(db: DatabaseSync, catalog: Catalog, req: { name: string; format: Format; conversationId: string; now: string }): Routed {
  const { name, format, conversationId, now } = req;
  if (name !== AUTO_ALIAS) return { resolved: catalog.resolve(name, format), switchedFrom: null };

  const row = db.prepare("select bound_model, bound_at from conversations where id = ?").get(conversationId) as
    | { bound_model: string | null; bound_at: string | null }
    | undefined;
  if (!row) throw new Error(`conversation ${conversationId} not found`);
  let { bound_model: bound, bound_at: at } = row;
  for (;;) {
    if (bound && at && catalog.has(bound) && Date.parse(now) - Date.parse(at) <= BINDING_TTL_MS) {
      const kept = catalog.resolve(bound, format);
      // an OpenAI client is not translated to an anthropic-kind model (D1 = A): it gets the stateless pick and leaves the binding as is
      if (format === "openai" && kept.provider.kind === "anthropic") return { resolved: catalog.resolve(name, format), switchedFrom: null };
      db.prepare("update conversations set bound_at = ? where id = ?").run(now, conversationId);
      return { resolved: { ...kept, requested: name, source: "alias" }, switchedFrom: null };
    }
    const pick = catalog.resolve(name, format);
    if (pick.source === "passthrough") return { resolved: pick, switchedFrom: null }; // no commons-auto alias configured: nothing to bind
    const won = bind(db, conversationId, bound, pick.model, now);
    if (won === pick.model) return { resolved: pick, switchedFrom: bound && bound !== won ? bound : null };
    // another request bound first: keep its model
    bound = won;
    at = now;
  }
}

/**
 * M11 §6.4: one smart-routing bind or upgrade. No message text: `reason` is the classifier's sentence or a rule's name.
 * Routing ladder §6.2: a ladder decision also carries family, raw score, rung, the candidate pool, how the pick was made and the classifier's model and prompt version.
 */
export type RouteDecision = {
  conversationId: string; at: string; tier: RouteTier; model: string;
  decidedBy: "model" | "rules" | "cap" | "upgrade" | "signal"; reason: string; confidence?: number | null; classifierRequestId?: string;
  family?: Family; score?: number | null; rung?: Rung; pool?: string[]; pick?: "random" | "only" | "stepped_up"; classifierModel?: string; classifierPrompt?: string;
  judgmentId?: string; provisional?: boolean; weighting?: "uniform" | "price"; borrowed?: boolean; // Jev router §8
};

export function recordDecision(db: DatabaseSync, d: RouteDecision): string {
  const id = `rd_${randomBytes(8).toString("hex")}`;
  db.prepare(
    "insert into route_decisions(id, conversation_id, at, tier, model, decided_by, reason, confidence, classifier_request_id, family, score, rung, pool, pick, classifier_model, classifier_prompt, judgment_id, provisional, weighting, borrowed) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, d.conversationId, d.at, d.tier, d.model, d.decidedBy, d.reason, d.confidence ?? null, d.classifierRequestId ?? null,
    d.family ?? null, d.score ?? null, d.rung ?? null, d.pool ? JSON.stringify(d.pool) : null, d.pick ?? null, d.classifierModel ?? null, d.classifierPrompt ?? null,
    d.judgmentId ?? null, d.provisional === undefined ? null : Number(d.provisional), d.weighting ?? null, d.borrowed === undefined ? null : Number(d.borrowed));
  return id;
}

/** The conversation's latest decision (by `at`, then insertion order), or undefined. */
/** The stored pool, or [] when the column is empty or unreadable: one bad row must not break the reader (judge, ladder, dashboard). */
function poolOf(s: string | null): string[] {
  try {
    return s ? (JSON.parse(s) as string[]) : [];
  } catch {
    return [];
  }
}

export function latestDecision(db: DatabaseSync, conversationId: string): (RouteDecision & { id: string }) | undefined {
  const r = db
    .prepare("select id, at, tier, model, decided_by, reason, confidence, classifier_request_id, family, score, rung, pool, pick, classifier_model, classifier_prompt, judgment_id, provisional, weighting, borrowed from route_decisions where conversation_id = ? order by at desc, rowid desc limit 1")
    .get(conversationId) as
    | { id: string; at: string; tier: RouteTier; model: string; decided_by: RouteDecision["decidedBy"]; reason: string; confidence: number | null; classifier_request_id: string | null;
        family: Family | null; score: number | null; rung: Rung | null; pool: string | null; pick: RouteDecision["pick"] | null; classifier_model: string | null; classifier_prompt: string | null;
        judgment_id: string | null; provisional: number | null; weighting: RouteDecision["weighting"] | null; borrowed: number | null }
    | undefined;
  if (!r) return undefined;
  const ladder = r.rung === null ? {} : { family: r.family!, score: r.score, rung: r.rung, pool: poolOf(r.pool), pick: r.pick!,
    ...(r.classifier_model ? { classifierModel: r.classifier_model } : {}), ...(r.classifier_prompt ? { classifierPrompt: r.classifier_prompt } : {}) };
  const jev = { ...(r.judgment_id ? { judgmentId: r.judgment_id } : {}), ...(r.provisional === null ? {} : { provisional: r.provisional === 1 }),
    ...(r.weighting ? { weighting: r.weighting } : {}), ...(r.borrowed === null ? {} : { borrowed: r.borrowed === 1 }) }; // absent when null, so older rows read back as before
  return { id: r.id, conversationId, at: r.at, tier: r.tier, model: r.model, decidedBy: r.decided_by, reason: r.reason, confidence: r.confidence, ...(r.classifier_request_id ? { classifierRequestId: r.classifier_request_id } : {}), ...ladder, ...jev };
}

/** Jev router §5.4: what a judgment led to. */
export type Acted = "bind" | "provisional" | "rebind" | "upgrade" | "shadow_down" | "none" | "failed";
/** One Jev call to store: the result (ok or an error code), the policy's rung and the rung bound before the call. */
export type Judgment = { conversationId: string; at: string; kind: "first" | "turn"; result: JevResult; rung: Rung | null; boundRung: Rung | null; acted: Acted };

/** Jev router §8: one `route_judgments` row; answers as columns, `family_p` and `p` as JSON, never message text. Returns the id. */
export function recordJudgment(db: DatabaseSync, j: Judgment): string {
  const id = `rj_${randomBytes(8).toString("hex")}`;
  const a = j.result.ok ? j.result.answer : null;
  db.prepare(
    "insert into route_judgments(id, conversation_id, at, kind, model, prompt, ok, error, ms, input_tokens, cost_usd, family, family_p, p, score, confidence, opener, cheap_fails, new_task, rung, bound_rung, acted) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, j.conversationId, j.at, j.kind, a?.model ?? null, JEV_PROMPT_VERSION, a ? 1 : 0, j.result.ok ? null : j.result.error, j.result.ms, a?.inputTokens ?? null, a?.costUsd ?? null,
    a?.family ?? null, a ? JSON.stringify(a.familyP) : null, a ? JSON.stringify(a.p) : null, a?.score ?? null, a?.confidence ?? null, a?.opener ?? null, a?.cheapFails ?? null, a?.newTask ?? null,
    j.rung, j.boundRung, j.acted);
  return id;
}

/** The router records a judgment before `commit` tells it the outcome, then sets what it did. */
export function setJudgmentActed(db: DatabaseSync, id: string, acted: Acted): void {
  db.prepare("update route_judgments set acted = ? where id = ?").run(acted, id);
}
