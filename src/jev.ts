import { createHash } from "node:crypto";
import { routeText } from "./classify.ts";
import type { Family, JevConfig, Rung } from "./config.ts";
import { personText } from "./turns.ts";

/** Jev router §7: what Jev reads. Named fields only; no tool calls or tool results. */
export type JevState = { newest_message: string; has_attached_document: boolean; recent_turns: { role: "user" | "assistant"; text: string }[] };
/** One Jev call, read: `score` is 1–5 (the API's 0-based score + 1), `p` the five level probabilities, `newTask` null on a first message. */
export type JevAnswer = {
  model: string;
  family: Family;
  familyP: Record<Family, number>;
  p: [number, number, number, number, number];
  score: number;
  confidence: number;
  opener: number;
  cheapFails: number;
  newTask: number | null;
  inputTokens: number;
  costUsd: number;
};
/** Errors are codes only, never a response body or the key (Review Focus 5). */
export type JevResult = ({ ok: true; answer: JevAnswer } | { ok: false; error: "jev.timeout" | "jev.unreachable" | "jev.unreadable" | `jev.http_${number}` }) & { ms: number };

const FAMILIES: Family[] = ["chat", "code", "deep"]; // order matters: Jev leans to the first option, so any bias goes to the cheapest family (§7)

/** Spec §7 table. The ids are not sent to Jev, so each question's meaning is all in its instructions. Any wording edit changes JEV_PROMPT_VERSION. */
export function jevQuestions(first: boolean): Record<string, unknown> {
  const q: Record<string, unknown> = {
    family: {
      type: "choice",
      instructions: "What kind of task does the user's `newest_message` ask for? Use `recent_turns` only to understand what it refers to.",
      criteria: {
        chat: {
          what: "conversation, questions and explanations, facts, advice, recipes, writing, rewriting or translating text, small talk, and questions about software, AI models or tools that need no code written or read",
          not_for: "writing, fixing or reading code",
        },
        code: {
          what: "writing, fixing, reviewing or explaining code, scripts, queries, stack traces, configuration files, or reading a project's files",
          not_for: "general questions about a product or tool",
        },
        deep: {
          what: "multi-step analysis, comparing several options, planning, design or architecture, research across sources, a long or attached document (`has_attached_document`)",
          not_for: "a simple question on a technical topic",
        },
      },
    },
    complexity: {
      type: "score",
      instructions:
        "What is the WEAKEST language model that would answer the user's `newest_message` well, given what `recent_turns` shows the conversation is about? Judge the task, not its length alone.",
      criteria: [
        "any tiny model. A greeting, thanks, a one-line fact, a yes/no question.",
        "a small model. A short explanation, translating or rewording a short text, simple arithmetic, a one-line code change.",
        "a solid cheap model. An ordinary question needing a few paragraphs, a short summary, a small self-contained function or fix.",
        "the best of the cheap models. Several connected steps, a longer piece of writing, code across more than one function, advice with trade-offs.",
        "only a strong, expensive model. Hard multi-step reasoning, design, research across sources, long documents, or a task where a weak answer would be costly.",
      ],
    },
    opener: {
      type: "noul",
      instructions:
        "Is the user's `newest_message` only a greeting, thanks, acknowledgement, small talk, or an opener that announces a topic without asking for anything concrete yet?",
      criteria: { true: "no task to do yet", false: "there is something concrete to answer or do" },
    },
    cheap_fails: {
      type: "noul",
      instructions: "Would a cheap, fast language model most likely give a clearly worse answer to the user's `newest_message` than a frontier model?",
    },
  };
  if (!first)
    q.new_task = {
      type: "noul",
      instructions: "Does the user's `newest_message` start a new task unrelated to what `recent_turns` were about, rather than continuing, refining or following up on it?",
    };
  return q;
}

/** First 8 hex of sha256 over both question sets: stored on every judgment and decision; a test pins the literal. */
export const JEV_PROMPT_VERSION = createHash("sha256").update(JSON.stringify([jevQuestions(true), jevQuestions(false)])).digest("hex").slice(0, 8);

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

/** The newest person text and, on a later turn, the last `context_turns` user/assistant texts before it (empty texts dropped). */
export function jevState(body: Record<string, unknown>, cfg: JevConfig, first: boolean): JevState {
  const { text, hasDocument } = routeText(body);
  const msgs = (body.messages as { role?: string; content?: unknown }[] | undefined) ?? [];
  const lastUser = msgs.map((m) => m?.role).lastIndexOf("user");
  const recent =
    first || cfg.context_turns === 0 // slice(-0) would keep everything
    ? []
    : msgs
        .slice(0, Math.max(lastUser, 0))
        .filter((m) => m?.role === "user" || m?.role === "assistant")
        .map((m) => ({ role: m.role as "user" | "assistant", text: personText(m.content) }))
        .filter((t) => t.text !== "")
        .slice(-cfg.context_turns)
        .map((t) => ({ role: t.role, text: cut(t.text, cfg.context_chars) }));
  return { newest_message: cut(text, cfg.max_chars), has_attached_document: hasDocument, recent_turns: recent };
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const noul = (v: unknown): number | null => {
  const a = obj(v);
  return a && a.type === "noul" && num(a.noul) ? a.noul : null;
};

/** The documented response shape → JevAnswer, or null when any asked question is missing or malformed (Review Focus 4). */
export function parseJev(json: unknown, first: boolean, pricePerMtok: number): JevAnswer | null {
  const r = obj(json);
  const answers = obj(r?.answers);
  const usage = obj(r?.usage);
  if (!r || !answers || !usage || typeof r.model !== "string" || !num(usage.input_tokens)) return null;
  const fam = obj(answers.family);
  const famP = obj(fam?.probabilities);
  if (!fam || fam.type !== "choice" || !FAMILIES.includes(fam.choice as Family) || !famP || !FAMILIES.every((f) => num(famP[f]))) return null;
  const cx = obj(answers.complexity);
  const cxP = obj(cx?.probabilities);
  const levels = ["0", "1", "2", "3", "4"];
  if (!cx || cx.type !== "score" || !num(cx.score) || !num(cx.confidence) || !cxP || !levels.every((k) => num(cxP[k]))) return null;
  const opener = noul(answers.opener);
  const cheapFails = noul(answers.cheap_fails);
  const newTask = first ? null : noul(answers.new_task);
  if (opener === null || cheapFails === null || (!first && newTask === null)) return null;
  return {
    model: r.model,
    family: fam.choice as Family,
    familyP: { chat: famP.chat as number, code: famP.code as number, deep: famP.deep as number },
    p: levels.map((k) => cxP[k]) as JevAnswer["p"],
    score: cx.score + 1,
    confidence: cx.confidence,
    opener,
    cheapFails,
    newTask,
    inputTokens: usage.input_tokens,
    costUsd: (usage.input_tokens * pricePerMtok) / 1e6,
  };
}

/** One POST to Jev. Never throws; a late answer is aborted by the timeout signal and never read. */
export async function jevJudge(cfg: JevConfig, state: JevState, first: boolean, fetchImpl: typeof fetch = fetch): Promise<JevResult> {
  const t0 = performance.now();
  const done = (r: { ok: true; answer: JevAnswer } | { ok: false; error: Exclude<JevResult, { ok: true }>["error"] }): JevResult => ({ ...r, ms: Math.round(performance.now() - t0) });
  try {
    const res = await fetchImpl(cfg.url, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: cfg.model, state, questions: jevQuestions(first) }),
      signal: AbortSignal.timeout(cfg.timeout_ms),
    });
    if (!res.ok) return done({ ok: false, error: `jev.http_${res.status}` }); // the body is never read: it may echo the key
    let json: unknown;
    try {
      json = await res.json();
    } catch (e) {
      return done({ ok: false, error: isTimeout(e) ? "jev.timeout" : "jev.unreadable" });
    }
    const answer = parseJev(json, first, cfg.price_in_per_mtok);
    return done(answer ? { ok: true, answer } : { ok: false, error: "jev.unreadable" });
  } catch (e) {
    return done({ ok: false, error: isTimeout(e) ? "jev.timeout" : "jev.unreachable" });
  }
}

const isTimeout = (e: unknown) => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

/** Spec §5.1, pure: strong wins; else small (sure → 1, unsure → 2); else middle. The family and `cheapFails` never move the rung. */
export function jevRung(a: JevAnswer, cfg: JevConfig): { rung: Rung; why: "strong" | "small" | "small, unsure" | "middle" } {
  if (a.p[4] >= cfg.strong_p) return { rung: 3, why: "strong" };
  if (a.p[0] + a.p[1] >= cfg.small_p) return a.confidence >= cfg.min_confidence ? { rung: 1, why: "small" } : { rung: 2, why: "small, unsure" };
  return { rung: 2, why: "middle" };
}
