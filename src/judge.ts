import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Catalog } from "./catalog.ts";
import type { Config } from "./config.ts";
import { priceRequests, type PricedRow } from "./cost.ts";
import { complete, type OwnCallDeps } from "./llm.ts";
import { OUTCOME_BLOCK } from "./memory/prompts.ts";
import { buildTranscript, parseOutcome } from "./memory/reflect.ts";
import { latestDecision } from "./router.ts";

/** Routing ladder §6.5: the fixed rubric, identical on every call so provider caching applies. Wording fixed by the user. */
export const JUDGE_SYSTEM = `You grade one conversation between a user and an AI assistant, for a gateway that measures whether its model routing worked. The user message gives how the conversation was routed, then the transcript; the middle of a long transcript may be cut. Reply with exactly one JSON object and nothing else:
{"outcome": {"task": "done" | "partial" | "failed" | "unclear", "label_ok": true | false | null, "note": "<one short sentence, no quotes from the conversation>"}}
- task: did the assistant accomplish what the user asked? done = fully, the user got what they needed. partial = only some of it, or with errors the user had to work around. failed = wrong or unusable, or the user gave up or had to ask again. unclear = the transcript does not show.
- label_ok: did the family and the rung fit this request? false if it clearly needed another kind of model, or a much stronger or much weaker one. null if you cannot tell.
Judge only what the transcript shows.`;

/**
 * The first person message and the last answer whole, the middle cut to `maxChars` (head + "…" line + tail, the two joining newlines included).
 * A transcript within `maxChars` is returned as it is.
 */
export function trimTranscript(turns: string[], maxChars: number): string {
  const full = turns.join("\n");
  if (full.length <= maxChars) return full;
  const ends = [full.indexOf("\nASSISTANT: "), full.indexOf("\nTOOL ")].filter((i) => i >= 0);
  const firstEnd = ends.length ? Math.min(...ends) : full.length;
  const at = full.lastIndexOf("\nASSISTANT: ");
  const lastStart = at > firstEnd ? at : full.length;
  const first = full.slice(0, firstEnd);
  const last = full.slice(lastStart + 1);
  const middle = full.slice(firstEnd + 1, lastStart);
  // the first and last each keep at least a third of the room; whatever fits whole stays whole, the middle takes what is left
  const room = Math.max(0, maxChars - 2); // the two joining newlines
  const third = Math.floor(room / 3);
  const f = cut(first, Math.max(third, room - last.length - middle.length));
  const l = cut(last, Math.max(third, room - f.length - middle.length));
  const m = cut(middle, room - f.length - l.length);
  return [f, m, l].filter((s) => s).join("\n");
}

/** `s` within `n` characters: head + "\n…\n" + tail when it is longer. */
const cut = (s: string, n: number) => {
  if (s.length <= n) return s;
  if (n < 5) return s.slice(0, Math.max(0, n));
  const head = Math.floor((n - 3) / 2);
  return `${s.slice(0, head)}\n…\n${s.slice(s.length - (n - 3 - head))}`;
};

/** Chars → tokens, on the safe side for a hard budget (Hebrew runs near 2 characters a token). */
const CHARS_PER_TOKEN = 2;
const JUDGE_MAX_TOKENS = 150;

export type JudgeOpts = { samplePct: number; since: string; model: string; maxUsd: number };
export type JudgeDeps = {
  db: DatabaseSync; catalog: Catalog; config: Config; own: OwnCallDeps; random?: () => number;
  /** complete() in production; a fake in tests (no network). */
  send?: typeof complete;
};
export type JudgeResult = { graded: number; costUsd: number; agreeTask: number | null; agreeLabel: number | null; stoppedAtBudget: boolean };

/**
 * `commons judge` (§6.5): re-grades a random sample of ladder conversations that have a reflection outcome and no judge outcome, one call each,
 * and writes `source 'judge'` rows. Throws before any call when the model is not in the catalog or is a ladder model. Stops before a call that
 * would pass `maxUsd` (estimated as the last call's cost), and after a call whose cost is unknown.
 */
export async function runJudge(deps: JudgeDeps, opts: JudgeOpts): Promise<JudgeResult> {
  const { db, config } = deps;
  const entry = config.models.find((m) => m.name === opts.model);
  if (!entry) throw new Error(`--model ${opts.model} is not a catalog model`);
  if (entry.family || entry.rung) throw new Error(`--model ${opts.model} is a ladder model (family or rung set); the judge never grades its own ladder`);
  const price = deps.catalog.price(opts.model, entry.provider);
  if (price?.in === undefined || price.out === undefined) throw new Error(`--model ${opts.model} has no known price (in and out); set price: in commons.yaml so the --max-usd budget can be kept`);
  const estimate = (user: string) => (Math.ceil((JUDGE_SYSTEM.length + user.length) / CHARS_PER_TOKEN) * price.in! + JUDGE_MAX_TOKENS * price.out!) / 1e6;
  const send = deps.send ?? complete;
  const draw = deps.random ?? Math.random;

  const candidates = (db.prepare(
    `select c.id from conversations c
     where exists (select 1 from route_decisions d where d.conversation_id = c.id and d.rung is not null and d.at >= ?)
       and exists (select 1 from route_outcomes o where o.conversation_id = c.id and o.source = 'reflection')
       and not exists (select 1 from route_outcomes o where o.conversation_id = c.id and o.source = 'judge')
     order by c.id`,
  ).all(opts.since) as { id: string }[]).map((r) => r.id);
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(draw() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!];
  }
  const sample = candidates.slice(0, Math.ceil((candidates.length * opts.samplePct) / 100)).sort();

  const turns = db.prepare("select idx from turns where conversation_id = ? order by idx");
  const served = db.prepare("select served_model from requests where conversation_id = ? and origin = 'client' and served_model is not null order by seq desc limit 1");
  const reflection = db.prepare("select task, label_ok from route_outcomes where conversation_id = ? and source = 'reflection' order by at desc, rowid desc limit 1");
  const priced = db.prepare("select r.*, m.provider_kind, e.price_json from requests r left join request_meta m on m.request_id = r.id left join engine_runs e on e.id = m.run_id where r.id = ?");
  const insert = db.prepare("insert into route_outcomes(id, conversation_id, decision_id, at, source, model_graded, task, label_ok, note, grader_model, cost_usd) values (?, ?, ?, ?, 'judge', ?, ?, ?, ?, ?, ?)");

  const result: JudgeResult = { graded: 0, costUsd: 0, agreeTask: null, agreeLabel: null, stoppedAtBudget: false };
  let lastCost = 0;
  let sameTask = 0;
  let sameLabel = 0;
  for (const id of sample) {
    const d = latestDecision(db, id);
    const model = (served.get(id) as { served_model: string } | undefined)?.served_model;
    if (!d?.rung || !d.family || !model) continue; // the latest decision is not a ladder one, or nothing was served: nothing to grade
    const transcript = (turns.all(id) as { idx: number }[]).map((t) => buildTranscript(db, id, t.idx - 1, t.idx, config.memory.withheld_tools)[0]?.text ?? "").filter((s) => s);
    const routed = OUTCOME_BLOCK(d.family, d.rung, d.score ?? null).split("\n")[0]; // the same routing sentence reflection sees
    const user = `${routed}\n\n${trimTranscript(transcript, (config.routing.judge_max_chars ?? 6000) - routed.length - 2)}`; // the whole user text within judge_max_chars
    // hard budget: priced before the call from its length, never below the last call's actual cost
    if (result.costUsd + Math.max(estimate(user), lastCost) > opts.maxUsd) {
      result.stoppedAtBudget = true;
      break;
    }
    const out = await send(deps.own, { model: opts.model, system: JUDGE_SYSTEM, user, maxTokens: JUDGE_MAX_TOKENS, purpose: "route_judge", timeoutMs: 60_000 });
    const row = out.requestId ? (priced.get(out.requestId) as PricedRow | undefined) : undefined;
    const cost = out.costUsd ?? (row ? priceRequests([row], deps.catalog).lines[0]?.computed ?? null : null);
    result.costUsd += cost ?? 0;
    lastCost = cost ?? 0;
    const o = parseOutcome(out.text);
    if (o) {
      insert.run(`ro_${randomBytes(8).toString("hex")}`, id, d.id, new Date().toISOString(), model, o.task, o.labelOk, o.note, opts.model, cost);
      result.graded++;
      const r = reflection.get(id) as { task: string; label_ok: number | null };
      if (r.task === o.task) sameTask++;
      if (r.label_ok === o.labelOk) sameLabel++;
    }
    if (cost === null) {
      result.stoppedAtBudget = true; // shortcut: an unpriced call stops the run, since the budget can no longer be kept; set a price in commons.yaml to judge more
      break;
    }
  }
  if (result.graded) {
    result.agreeTask = sameTask / result.graded;
    result.agreeLabel = sameLabel / result.graded;
  }
  return result;
}
