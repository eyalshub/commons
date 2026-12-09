// M10.6 §6.2: benchmark candidates. A free, ranked list of conversations with measurable trouble, to help the user choose cases by hand.
// It never marks a case and never reads a body: ids and numbers only (no prompt text). Costs use the run price snapshot (costLookup).
import type { DatabaseSync } from "node:sqlite";
import { costLookup, windowOf, windowRows, type CostedRow } from "./dashboard/queries.ts";
import type { Measure } from "./dashboard/metrics.ts";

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
  const rows = windowRows(db, w).filter((r) => r.origin === "client" && !SYNTHETIC.includes(r.conversation_id));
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
