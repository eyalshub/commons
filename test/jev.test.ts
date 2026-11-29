import { expect, it, test } from "vitest";
import type { JevConfig } from "../src/config.ts";
import { JEV_PROMPT_VERSION, jevJudge, jevQuestions, jevRung, jevState, parseJev, type JevAnswer } from "../src/jev.ts";

const KEY = "k-test-jev-0001";
const cfg: JevConfig = {
  key: KEY, model: "jev-1.14.0", url: "http://jev.test/v1/systemone", timeout_ms: 1000, max_chars: 6000, context_turns: 4, context_chars: 400,
  price_in_per_mtok: 0.042, small_p: 0.6, min_confidence: 0.5, strong_p: 0.35, opener_p: 0.7, turn_checks: true,
};
const response = (extra: Record<string, unknown> = {}) => ({
  model: "jev-1.14.0",
  answers: {
    family: { type: "choice", choice: "deep", confidence: 0.9, probabilities: { chat: 0.05, code: 0.05, deep: 0.9 } },
    complexity: { type: "score", score: 3, confidence: 0.7, probabilities: { "0": 0, "1": 0, "2": 0.2, "3": 0.7, "4": 0.1 } },
    opener: { type: "noul", noul: 0.02 },
    cheap_fails: { type: "noul", noul: 0.5 },
    ...extra,
  },
  usage: { input_tokens: 1000, output_tokens: 0 },
});
const state = { newest_message: "hi", has_attached_document: false, recent_turns: [] };
const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

test("JEV_PROMPT_VERSION is 8 hex chars, pinned", () => {
  expect(JEV_PROMPT_VERSION).toMatch(/^[0-9a-f]{8}$/);
  expect(JEV_PROMPT_VERSION).toBe("598b3245");
});

test("jevQuestions: family options in order chat, code, deep; new_task only on later turns; ids family, complexity, opener, cheap_fails", () => {
  const first = jevQuestions(true);
  expect(Object.keys(first)).toEqual(["family", "complexity", "opener", "cheap_fails"]);
  expect(Object.keys(jevQuestions(false))).toEqual(["family", "complexity", "opener", "cheap_fails", "new_task"]);
  const family = first.family as { criteria: Record<string, { what: string; not_for: string }> };
  expect(Object.keys(family.criteria)).toEqual(["chat", "code", "deep"]);
  expect(Object.values(family.criteria).every((o) => o.what && o.not_for)).toBe(true);
  expect((first.complexity as { criteria: string[] }).criteria).toHaveLength(5);
});

test("jevState: first message has no recent_turns; a later turn carries the last context_turns user/assistant texts cut to context_chars, tool messages left out; newest_message cut to max_chars", () => {
  const body = {
    messages: [
      { role: "system", content: "s" },
      { role: "user", content: "first question" },
      { role: "assistant", content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "f", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t1", content: "tool output" },
      { role: "assistant", content: "a".repeat(500) },
      { role: "user", content: "now" },
    ],
  };
  expect(jevState(body, cfg, true)).toEqual({ newest_message: "now", has_attached_document: false, recent_turns: [] });
  expect(jevState(body, cfg, false).recent_turns).toEqual([
    { role: "user", text: "first question" },
    { role: "assistant", text: "a".repeat(400) + "…" },
  ]);
  expect(jevState({ messages: [{ role: "user", content: "x".repeat(7000) }] }, cfg, true).newest_message).toBe("x".repeat(6000) + "…");
});

test("parseJev: the documented response shape → JevAnswer with score 1-based and costUsd = input_tokens × price / 1e6", () => {
  const a = parseJev(response(), true, 0.042);
  expect(a).toMatchObject({ model: "jev-1.14.0", family: "deep", familyP: { chat: 0.05, code: 0.05, deep: 0.9 }, score: 4, confidence: 0.7, p: [0, 0, 0.2, 0.7, 0.1], opener: 0.02, cheapFails: 0.5, newTask: null, inputTokens: 1000 });
  expect(a?.costUsd).toBeCloseTo(0.000042, 12);
});

test("parseJev: unknown family, a missing question, probabilities without keys 0-4 → null", () => {
  const r = response();
  expect(parseJev({ ...r, answers: { ...r.answers, family: { ...r.answers.family, choice: "writing" } } }, true, 0.042)).toBeNull();
  const { opener: _, ...noOpener } = r.answers;
  expect(parseJev({ ...r, answers: noOpener }, true, 0.042)).toBeNull();
  expect(parseJev(r, false, 0.042)).toBeNull(); // a later turn needs new_task
  expect(parseJev({ ...r, answers: { ...r.answers, complexity: { ...r.answers.complexity, probabilities: { a: 1 } } } }, true, 0.042)).toBeNull();
  expect(parseJev("nope", true, 0.042)).toBeNull();
});

test("jevJudge: 200 → ok; 401 → jev.http_401; a fetch that rejects → jev.unreachable; slower than timeout_ms → jev.timeout; unreadable 200 → jev.unreadable; never throws", async () => {
  const ok = await jevJudge(cfg, state, true, reply(200, response()));
  expect(ok.ok && ok.answer.family).toBe("deep");
  expect(typeof ok.ms).toBe("number");
  expect(await jevJudge(cfg, state, true, reply(401, {}))).toMatchObject({ ok: false, error: "jev.http_401" });
  const rejects = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
  expect(await jevJudge(cfg, state, true, rejects)).toMatchObject({ ok: false, error: "jev.unreachable" });
  const slow = ((_u: string, init: RequestInit) =>
    new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
  const late = await jevJudge({ ...cfg, timeout_ms: 100 }, state, true, slow);
  expect(late).toMatchObject({ ok: false, error: "jev.timeout" });
  expect(late.ms).toBeGreaterThanOrEqual(90);
  expect(await jevJudge(cfg, state, true, reply(200, { answers: {} }))).toMatchObject({ ok: false, error: "jev.unreadable" });
});

test("jevJudge: the request carries Bearer <key>, model cfg.model, the state and the questions; no error result contains the key", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const capture = (async (url: string, init: RequestInit) => {
    seen = { url, init };
    return new Response(JSON.stringify({ error: `bad key ${KEY}` }), { status: 403 });
  }) as unknown as typeof fetch;
  const result = await jevJudge(cfg, state, false, capture);
  expect(seen?.url).toBe(cfg.url);
  expect((seen?.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
  expect(JSON.parse(seen?.init.body as string)).toEqual({ model: "jev-1.14.0", state, questions: jevQuestions(false) });
  expect(result).toMatchObject({ ok: false, error: "jev.http_403" });
  expect(JSON.stringify(result)).not.toContain(KEY);
  const thrower = (async () => { throw new Error(`refused for ${KEY}`); }) as unknown as typeof fetch;
  expect(JSON.stringify(await jevJudge(cfg, state, true, thrower))).not.toContain(KEY);
});

const answer = (p: JevAnswer["p"], confidence: number, extra: Partial<JevAnswer> = {}): JevAnswer => ({
  model: "jev-1.14.0", family: "chat", familyP: { chat: 1, code: 0, deep: 0 }, p, score: 1, confidence, opener: 0, cheapFails: 0, newTask: null, inputTokens: 0, costUsd: 0, ...extra,
});

it.each([
  [[0, 0, 0.2, 0.4, 0.4], 0.6, 3, "strong"],
  [[0.5, 0.3, 0.2, 0, 0], 0.8, 1, "small"],
  [[0.5, 0.3, 0.2, 0, 0], 0.4, 2, "small, unsure"],
  [[0, 0.1, 0.6, 0.3, 0], 0.9, 2, "middle"],
  [[0.3, 0.3, 0, 0, 0.4], 0.9, 3, "strong"],
] as [JevAnswer["p"], number, number, string][])("jevRung: spec §5.1 table: p %j, confidence %s → rung %s (%s)", (p, confidence, rung, why) => {
  expect(jevRung(answer(p, confidence), cfg)).toEqual({ rung, why });
});

test("jevRung: deep is not forced to rung 3; cheapFails alone never gives rung 3", () => {
  expect(jevRung(answer([0.9, 0.1, 0, 0, 0], 0.9, { family: "deep" }), cfg).rung).toBe(1);
  expect(jevRung(answer([0, 0.1, 0.6, 0.3, 0], 0.9, { cheapFails: 0.99 }), cfg).rung).toBe(2);
});
