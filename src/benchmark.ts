// M10.6 §6.2: benchmark candidates. A free, ranked list of conversations with measurable trouble, to help the user choose cases by hand.
// It never marks a case and never reads a body: ids and numbers only (no prompt text). Costs use the run price snapshot (costLookup).
import type { DatabaseSync } from "node:sqlite";
import { costLookup, windowOf, windowRows, type CostedRow } from "./dashboard/queries.ts";
import type { Measure } from "./dashboard/metrics.ts";
import { estimateUsd } from "./dashboard/spend.ts";
import type { Catalog } from "./catalog.ts";
import type { Config } from "./config.ts";
import type { EventSink } from "./events.ts";
import { trimTranscript } from "./judge.ts";
import { complete, type OwnCallDeps } from "./llm.ts";

export type Reason = "cost_per_turn" | "searches" | "oversized" | "tool_error" | "abandoned" | "fallback" | "error" | "long_loop";
export type Candidate = {
  conversation_id: string;
  score: number;
  reasons: { code: Reason; value: number }[];
  marked: boolean;
  review?: { problematic: boolean; kind: string; reason: string; model: string; at: string };
};

/** Own, side and dashboard conversations are not a question someone asked. */
const SYNTHETIC = ["cv_side", "cv_commons", "cv_dashboard"];
/** Agent requests in one turn from which a loop counts as long (shortcut: a fixed number, no config; make it `measure` when it needs tuning). */
export const LONG_LOOP_MIN = 20;

/**
 * The top `top` conversations of the range by trouble. Each reason has a value per conversation (cost per turn in USD, searches per turn, a count
 * of oversized or failed tool results, abandoned turns, fallbacks, error rows, requests in the longest turn); a conversation's score is the sum of
 * value / the largest value of that reason, so one reason weighs at most 1. Conversations without any reason are left out.
 */
export function candidates(db: DatabaseSync, range: { from: string; to: string; tz: string }, top: number, measure: Pick<Measure, "tool_result_warn_chars" | "search_tools">): Candidate[] {
  const w = windowOf(range.from, range.to, range.tz);
  const rows = windowRows(db, w).filter((r) => r.origin === "client" && r.endpoint !== "count_tokens" && !SYNTHETIC.includes(r.conversation_id));
  if (!rows.length) return [];
  const price = costLookup(rows as CostedRow[]);
  type Acc = Record<Reason, number> & { turns: Set<string>; cost: number; searches: number; perTurn: Map<string, number> };
  const acc = new Map<string, Acc>();
  const of = (id: string): Acc =>
    acc.get(id) ?? acc.set(id, { cost_per_turn: 0, searches: 0, oversized: 0, tool_error: 0, abandoned: 0, fallback: 0, error: 0, long_loop: 0, turns: new Set(), cost: 0, perTurn: new Map() }).get(id)!;
  // windowRows carries no turn id: a covered read (requests_conversation) of these conversations maps each request to its turn
  const turnOf = new Map(
    (db.prepare("select id, turn_id from requests indexed by requests_conversation where conversation_id in (select value from json_each(?)) and at >= ? and at < ? and turn_id is not null")
      .all(JSON.stringify([...new Set(rows.map((r) => r.conversation_id))]), w.fromIso, w.toIso) as { id: string; turn_id: string }[]).map((r) => [r.id, r.turn_id]),
  );
  for (const r of rows) {
    const a = of(r.conversation_id);
    if (r.ok === 0) a.error++; // request_meta.ok: an error row (the error body itself is never read)
    a.cost += price(r as CostedRow)?.cost ?? 0; // an unknown cost counts 0 here: it only misses a ranking, never invents one
    const turn = turnOf.get(r.id);
    if (turn) {
      a.turns.add(turn);
      a.perTurn.set(turn, (a.perTurn.get(turn) ?? 0) + 1);
    }
  }
  const mine = (id: unknown) => acc.get(String(id));
  const between = [w.fromIso, w.toIso];
  for (const t of db.prepare("select r.conversation_id as cid, tc.name, tc.result_chars, tc.result_error from tool_calls tc join requests r on r.id = tc.request_id where r.at >= ? and r.at < ?").all(...between) as Record<string, any>[]) {
    const a = mine(t.cid);
    if (!a) continue;
    if (measure.search_tools.includes(t.name)) a.searches++;
    if (t.result_chars !== null && t.result_chars > measure.tool_result_warn_chars) a.oversized++;
    if (t.result_error === 1) a.tool_error++;
  }
  for (const t of db.prepare("select t.conversation_id as cid, count(*) as n from turns t join requests r on r.conversation_id = t.conversation_id and r.seq = t.started_seq where t.status = 'abandoned' and r.at >= ? and r.at < ? group by 1").all(...between) as Record<string, any>[]) {
    const a = mine(t.cid);
    if (a) a.abandoned = t.n;
  }
  for (const t of db.prepare("select conversation_id as cid, count(*) as n from events where code like 'fallback.%' and at >= ? and at < ? group by 1").all(...between) as Record<string, any>[]) {
    const a = mine(t.cid);
    if (a) a.fallback = t.n;
  }
  for (const a of acc.values()) {
    a.cost_per_turn = a.turns.size ? a.cost / a.turns.size : 0;
    a.searches = a.turns.size ? a.searches / a.turns.size : 0;
    const longest = Math.max(0, ...a.perTurn.values());
    a.long_loop = longest >= LONG_LOOP_MIN ? longest : 0;
  }
  const CODES: Reason[] = ["cost_per_turn", "searches", "oversized", "tool_error", "abandoned", "fallback", "error", "long_loop"];
  const max = Object.fromEntries(CODES.map((c) => [c, Math.max(0, ...[...acc.values()].map((a) => a[c]))])) as Record<Reason, number>;
  const marked = new Set<string>();
  for (const m of db.prepare("select a.target_kind, a.target_id, (select conversation_id from requests where id = a.target_id) as rcid from annotations a where a.label = 'benchmark' and a.status = 'open'").all() as Record<string, any>[])
    marked.add(String(m.target_kind === "request" ? m.rcid : m.target_id));
  const reviews = new Map<string, Candidate["review"]>();
  for (const e of db.prepare("select at, json from events where code = 'benchmark.reviewed' order by at, id").all() as { at: string; json: string | null }[]) {
    try {
      const j = JSON.parse(e.json ?? "{}");
      if (typeof j.conversation_id === "string") reviews.set(j.conversation_id, { problematic: !!j.problematic, kind: String(j.kind ?? ""), reason: String(j.reason ?? ""), model: String(j.model ?? ""), at: e.at });
    } catch {
      /* an unreadable event is not a review */
    }
  }
  const out: Candidate[] = [];
  for (const [id, a] of acc) {
    const reasons = CODES.filter((c) => a[c] > 0).map((code) => ({ code, value: a[code] }));
    if (!reasons.length) continue;
    const review = reviews.get(id);
    out.push({ conversation_id: id, score: reasons.reduce((s, r) => s + r.value / max[r.code], 0), reasons, marked: marked.has(id), ...(review ? { review } : {}) });
  }
  return out.sort((x, y) => y.score - x.score || x.conversation_id.localeCompare(y.conversation_id)).slice(0, top);
}

// ---- §6.2 paid review: a strong model reads the top candidates, one call each, on request only ----

export const REVIEW_SYSTEM = `You help choose test cases for benchmarking an AI gateway. The user message is one conversation between a user and an AI assistant: the user turns, the assistant answers, and the names of the tools it called. Say whether it was a problematic or hard case worth keeping in a benchmark set.
Answer with JSON only: {"problematic": true | false, "kind": "<one word: code, search, chat, tools, other>", "reason": "<one sentence on what went wrong or was hard>", "why_benchmark": "<one sentence on why it would or would not make a good case>"}
Judge only what the conversation shows.`;
const REVIEW_MAX_TOKENS = 200;
export type Review = { problematic: boolean; kind: string; reason: string; why_benchmark: string };

/** The JSON object in a model answer (bare, fenced or with text around it); null when it is not a review. */
export function parseReview(text: string): Review | null {
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  if (a < 0 || b < a) return null;
  try {
    const j = JSON.parse(text.slice(a, b + 1));
    if (typeof j.problematic !== "boolean" || typeof j.kind !== "string" || typeof j.reason !== "string" || typeof j.why_benchmark !== "string") return null;
    return { problematic: j.problematic, kind: j.kind, reason: j.reason, why_benchmark: j.why_benchmark };
  } catch {
    return null;
  }
}

/** One conversation as the review sees it: masked turn texts and the tool names of each turn, cut to `maxChars` (tool results are never sent). */
export function reviewInput(db: DatabaseSync, id: string, maxChars: number, mask: (t: string) => string): string {
  const tools = db.prepare("select tc.name from tool_calls tc join requests r on r.id = tc.request_id where r.turn_id = ? order by r.seq, tc.rowid");
  const turns = (db.prepare("select id, idx, prompt_text from turns where conversation_id = ? order by idx").all(id) as { id: string; idx: number; prompt_text: string | null }[]).map((t) => {
    const names = (tools.all(t.id) as { name: string }[]).map((c) => c.name);
    return mask(`USER: ${t.prompt_text ?? ""}`) + (names.length ? `
TOOLS: ${names.join(", ")}` : "");
  });
  return trimTranscript(turns, maxChars);
}

/** Upper-bound cost in USD of reviewing these inputs; null when the model has no known price. */
export function reviewEstimate(catalog: Catalog, model: string, inputs: string[]): number | null {
  let sum = 0;
  for (const i of inputs) {
    const c = estimateUsd(catalog, model, "anthropic", REVIEW_SYSTEM.length + i.length, REVIEW_MAX_TOKENS);
    if (c === null) return null;
    sum += c;
  }
  return sum;
}

export type ReviewDeps = { own: OwnCallDeps; db: DatabaseSync; cfg: Pick<Config["measure"], "review_max_chars">; event: EventSink["event"]; mask: (t: string) => string; send?: typeof complete };

/** Reviews each conversation once and writes one `benchmark.reviewed` event per readable verdict; a failed call or an unreadable answer is counted, never thrown. */
export async function reviewCandidates(deps: ReviewDeps, ids: string[], model: string): Promise<{ reviewed: number; failed: number }> {
  const send = deps.send ?? complete;
  const out = { reviewed: 0, failed: 0 };
  for (const id of ids) {
    try {
      const user = reviewInput(deps.db, id, deps.cfg.review_max_chars, deps.mask);
      const r = parseReview((await send(deps.own, { model, system: REVIEW_SYSTEM, user, maxTokens: REVIEW_MAX_TOKENS, purpose: "benchmark.review", timeoutMs: 120_000 })).text);
      if (!r) {
        out.failed++;
        continue;
      }
      deps.event({ kind: "maintenance", code: "benchmark.reviewed", conversationId: id, json: { conversation_id: id, model, ...r } });
      out.reviewed++;
    } catch {
      out.failed++; // the failed call is already an error row and event through own.log
    }
  }
  return out;
}
