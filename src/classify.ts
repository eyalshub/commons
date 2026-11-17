import { CLASSIFIER_DEFAULTS, type RoutingConfig } from "./config.ts";
import { complete, type OwnCallDeps } from "./llm.ts";
import type { RouteTier } from "./route-rules.ts";
import { personText } from "./turns.ts";

/** M11 §5.2: the classifier's instructions. Asks for one JSON object; Amendment A §10.1 adds `confidence`. */
export const CLASSIFIER_SYSTEM = `You size a chat request so a gateway can pick a model. Read the user's message and answer with exactly one JSON object, nothing else:
{"tier": "fast" | "balanced" | "code" | "deep", "confidence": <0.0-1.0>, "reason": "<one short sentence>"}
- fast: greetings, short facts, small talk, translation or rewording of a short text, simple arithmetic.
- balanced: ordinary questions and explanations, advice, summaries of short text, most everyday chat.
- code: writing, fixing, reviewing or explaining code, scripts, queries, stack traces, configuration.
- deep: multi-step reasoning, analysis, comparison of several options, planning, design, research, long or attached documents, anything where a weak answer would be costly.
confidence is how sure you are of the tier. When unsure between two tiers, pick the stronger one. The message may be in Hebrew or English.`;

const TIERS = new Set<string>(["fast", "balanced", "code", "deep"]);
export type Classified = { tier: RouteTier; confidence: number | null; reason: string };

/** The classifier's answer: the object bare, in a code fence, or with text around it. Null for anything else or an unknown tier. Confidence null when missing or out of [0, 1]. */
export function parseTier(text: string): Classified | null {
  const m = /\{[^{}]*\}/.exec(text);
  if (!m) return null;
  let o: { tier?: unknown; confidence?: unknown; reason?: unknown };
  try {
    o = JSON.parse(m[0]);
  } catch {
    return null;
  }
  if (typeof o.tier !== "string" || !TIERS.has(o.tier)) return null;
  const c = o.confidence;
  const confidence = typeof c === "number" && c >= 0 && c <= 1 ? c : null;
  return { tier: o.tier as RouteTier, confidence, reason: typeof o.reason === "string" ? o.reason.trim().slice(0, 200) : "" };
}

type Msg = { role?: string; content?: unknown };
const DOC = /<source\b|<context>|\[document\]|<file\b/i; // shortcut: Open WebUI file/RAG markers seen in its prompts; pin with a capture if it misses files

/** The newest person text of a request (text parts only, scaffolding removed) and whether a document rides with it. */
export function routeText(body: Record<string, unknown>): { text: string; hasDocument: boolean } {
  const msgs = (body.messages as Msg[] | undefined) ?? [];
  const last = [...msgs].reverse().find((m) => m?.role === "user");
  const text = personText(last?.content);
  const parts = Array.isArray(last?.content) ? (last.content as { type?: string }[]) : [];
  const hasDocument = DOC.test(text) || parts.some((p) => p?.type === "document" || p?.type === "file");
  return { text, hasDocument };
}

/** The previous person text (the user message before the newest one), for the regenerate check. */
export function previousText(body: Record<string, unknown>): string | undefined {
  const users = ((body.messages as Msg[] | undefined) ?? []).filter((m) => m?.role === "user");
  return users.length >= 2 ? personText(users[users.length - 2]!.content) : undefined;
}

/** One classifier call; null on timeout, error or an unreadable answer (never throws). The call is recorded as an own call, purpose `route`. */
export async function classify(own: OwnCallDeps, routing: RoutingConfig, text: string): Promise<(Classified & { requestId?: string }) | null> {
  try {
    const out = await complete(own, {
      model: routing.classifier ?? "deepseek/deepseek-v4-flash",
      system: CLASSIFIER_SYSTEM,
      user: text.slice(0, routing.classifier_max_chars ?? CLASSIFIER_DEFAULTS.max_chars),
      maxTokens: 100,
      purpose: "route",
      timeoutMs: routing.classifier_timeout_ms ?? CLASSIFIER_DEFAULTS.timeout_ms,
    });
    const parsed = parseTier(out.text);
    return parsed && { ...parsed, ...(out.requestId ? { requestId: out.requestId } : {}) };
  } catch {
    return null;
  }
}
