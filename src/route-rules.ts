/**
 * M11 §5.4: the free tier rules, and the tier order used by the one upgrade. Pure functions, pinned by fixtures/route-cases.json
 * and fixtures/route-signals.json. Hebrew and English (the user writes both).
 */
import type { Family, Rung } from "./config.ts";

export type RouteTier = "fast" | "balanced" | "code" | "deep";

/** Routing ladder §5.3: where a rules tier lands on the ladder (rules fallback, and the rules upgrade on later messages). */
export function ladderOfTier(t: RouteTier): { family: Family; rung: Rung } {
  return t === "fast" ? { family: "chat", rung: 1 } : t === "balanced" ? { family: "chat", rung: 2 } : t === "code" ? { family: "code", rung: 2 } : { family: "deep", rung: 3 };
}

const RANK: Record<RouteTier, number> = { fast: 0, balanced: 1, code: 2, deep: 2 }; // code = deep: no move between them

/** `a` strictly stronger than `b`: fast < balanced < code = deep. */
export function stronger(a: RouteTier, b: RouteTier): boolean {
  return RANK[a] > RANK[b];
}

/** Amendment A §10.2: the tier a dissatisfaction signal upgrades to; undefined when already at the top. */
export function nextStronger(t: RouteTier): RouteTier | undefined {
  return t === "fast" ? "balanced" : t === "balanced" ? "deep" : undefined;
}

const DEEP_EN = ["analyze", "analyse", "compare", "comparison", "design", "architecture", "prove", "proof", "plan ", "strategy", "trade-off", "tradeoff", "pros and cons", "in depth", "step by step", "evaluate", "research"];
const DEEP_HE = ["נתח", "ניתוח", "השווה", "השוואה", "תכנן", "תכנון", "תוכנית", "אסטרטגי", "ארכיטקטורה", "הוכח", "הוכחה", "יתרונות וחסרונות", "לעומק", "שלב אחר שלב", "הערך", "מחקר", "חקור"];
const CODE_EN = ["code", "function", "bug", "error", "exception", "stack trace", "compile", "script", "regex", "sql", "typescript", "javascript", "python", "refactor", "debug"];
const CODE_HE = ["קוד", "פונקציה", "באג", "שגיאה", "סקריפט", "תכנות", "דיבאג"];
const STACK = /(^|\n)\s*(at \S+ \(|Traceback \(most recent call last\)|File "[^"]+", line \d+|\w+Error: )/;

const has = (text: string, words: string[]) => words.some((w) => text.includes(w));

/** The tier the rules give the newest person text; `reason` is the rule's name. Empty or image-only text → balanced. */
export function rulesTier(text: string, hasDocument: boolean): { tier: RouteTier; reason: string } {
  const t = text.trim();
  const low = t.toLowerCase();
  if (hasDocument) return { tier: "deep", reason: "rule:document" };
  if (t.length > 2000) return { tier: "deep", reason: "rule:long" };
  if (has(low, DEEP_EN) || has(t, DEEP_HE)) return { tier: "deep", reason: "rule:deep_keyword" };
  if (t.includes("```")) return { tier: "code", reason: "rule:code_block" };
  if (STACK.test(t)) return { tier: "code", reason: "rule:stack_trace" };
  if (has(low, CODE_EN) || has(t, CODE_HE)) return { tier: "code", reason: "rule:code_keyword" };
  if (!t) return { tier: "balanced", reason: "rule:default" };
  if (t.length < 120) return { tier: "fast", reason: "rule:short" }; // tuned on the fixture: a 168-char Hebrew request for detail is balanced
  return { tier: "balanced", reason: "rule:default" };
}

/** Amendment A §10.2: short correction phrases. Matched on whole text under 200 chars, case-insensitive. */
const CORRECTIONS = [
  "לא נכון", "טעית", "טעות", "זה לא עובד", "לא עובד", "לא עבד", "זה לא מה שביקשתי", "לא הבנת", "שוב", "נסה שוב", "תתקן", "לא מדויק",
  "wrong", "incorrect", "that's not right", "that is not right", "not what i asked", "doesn't work", "does not work", "didn't work", "try again", "you misunderstood", "not correct",
];

/** The correction phrase a short person text carries, or undefined. Whole words only, so "שוב" does not match "חשוב". */
export function correctionOf(text: string): string | undefined {
  const t = text.trim().toLowerCase();
  if (!t || t.length >= 200) return undefined;
  const edge = (c: string | undefined) => c === undefined || !/[a-z0-9֐-׿]/.test(c);
  return CORRECTIONS.find((p) => {
    for (let i = t.indexOf(p); i >= 0; i = t.indexOf(p, i + 1)) if (edge(t[i - 1]) && edge(t[i + p.length])) return true;
    return false;
  });
}
