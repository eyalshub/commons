import { expect, test, vi } from "vitest";
import { CLASSIFIER_SYSTEM, classifyLadder, LADDER_PROMPT_VERSION, LADDER_SYSTEM, parseLadder, parseTier, routeText } from "../src/classify.ts";
import { brokenModels, ladderPool, pickWeighted, rungOf } from "../src/smart-route.ts";
import { Catalog } from "../src/catalog.ts";
import { openDb } from "../src/db.ts";
import type { OwnCallDeps } from "../src/llm.ts";
import type { Config, ModelEntry } from "../src/config.ts";
import { startCommons } from "./helpers/mock-upstream.ts";
import type { FixtureLine } from "./helpers/replay.ts";

type Obj = Record<string, any>;
const TOKEN = "tok-owui-smart-0001";
const CLIENTS: Config["clients"] = { owui: { token: TOKEN, mode: "chat", side_models: [] } };
const MODELS: ModelEntry[] = [
  { name: "m-fast", provider: "openai", tier: "fast", price: { in: 0.1, out: 0.4 } },
  { name: "m-bal", provider: "openai", tier: "balanced", price: { in: 1, out: 4 } },
  { name: "m-deep", provider: "openai", tier: "deep", price: { in: 3, out: 15 } },
];
const SMART: Config["routing"] = { fallback: true, smart: true, classifier: "m-fast", classifier_timeout_ms: 300, classifier_max_chars: 4000, daily_cap_usd: null, min_confidence: 0.7, signals: true };
const ANSWER: FixtureLine = {
  seq: 1, at: "2026-11-17T10:00:00Z", endpoint: "/v1/chat/completions", client: { name: "openwebui" as any }, model: { requested: "commons-auto", served: "m-bal", provider: "openai" }, stream: false,
  request: { toolCount: 0, messageCount: 1, new: { kind: "user_text", text: "x" } },
  response: { status: 200, stopReason: "stop", content: [{ role: "assistant", content: "ok" }], usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 }, firstByteMs: 1, durationMs: 1 },
};
const isClassifier = (b: Obj) => b.messages?.[0]?.content === CLASSIFIER_SYSTEM;
/** The classifier answers by the user text: "DEEP …" → deep, "CODE …" → code, "SLOW …" → past the timeout, "SHY …" → fast at 0.4, else fast 0.9. */
const reply = (b: Obj) => {
  if (!isClassifier(b)) return String(b.messages?.at(-1)?.content ?? "").startsWith("LAGANS") ? { delayMs: 600 } : undefined;
  const t: string = b.messages[1].content;
  const json = (tier: string, confidence: number) => [{ role: "assistant", content: `{"tier":"${tier}","confidence":${confidence},"reason":"test"}` }];
  if (t.startsWith("SLOW")) return { content: json("deep", 1), delayMs: 800 };
  if (t.startsWith("DEEP")) return { content: json("deep", 0.9) };
  if (t.startsWith("CODE")) return { content: json("code", 0.9) };
  if (t.startsWith("SHY")) return { content: json("fast", 0.4) };
  return { content: json("fast", 0.9) };
};

async function setup(routing: Config["routing"] = SMART, models: ModelEntry[] = MODELS) {
  const c = await startCommons([ANSWER], { clients: CLIENTS, models, aliases: { "commons-auto": { pick: "balanced" } }, routing, reply });
  const chat = async (messages: Obj[], model = "commons-auto") => {
    const r = await fetch(`${c.base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ model, messages, stream: false }) });
    await r.text();
    return r.status;
  };
  const served = () => (c.db.prepare("select served_model from requests where origin = 'client' order by rowid").all() as Obj[]).map((r) => r.served_model);
  const decisions = () => c.db.prepare("select tier, model, decided_by, reason, confidence from route_decisions order by rowid").all() as Obj[];
  const classifierCalls = () => c.mock.calls.filter((x) => isClassifier(x.body as Obj)).length;
  return { c, chat, served, decisions, classifierCalls };
}
const u = (content: string) => ({ role: "user", content });
const a = (content: string) => ({ role: "assistant", content });

test("parseTier: bare, fenced, wrapped; unknown tier or no object → null; confidence out of range → null", () => {
  expect(parseTier('{"tier":"deep","confidence":0.8,"reason":"multi-part plan"}')).toEqual({ tier: "deep", confidence: 0.8, reason: "multi-part plan" });
  expect(parseTier('```json\n{"tier":"deep","reason":"x"}\n```')).toEqual({ tier: "deep", confidence: null, reason: "x" });
  expect(parseTier('Sure! {"tier":"fast","confidence":1.5,"reason":"greeting"} hope it helps')).toEqual({ tier: "fast", confidence: null, reason: "greeting" });
  expect(parseTier('{"tier":"huge"}')).toBeNull();
  expect(parseTier("deep")).toBeNull();
  expect(parseTier("")).toBeNull();
});

test("parseLadder: bare and fenced; M11's tier shape, a score outside 1-5 or not an integer, an unknown family → null; confidence out of range → null", () => {
  const want = { family: "code", score: 3, confidence: 0.8, reason: "fix" };
  expect(parseLadder('{"family":"code","complexity":3,"confidence":0.8,"reason":"fix"}')).toEqual(want);
  expect(parseLadder('```json\n{"family":"code","complexity":3,"confidence":0.8,"reason":"fix"}\n```')).toEqual(want);
  expect(parseLadder('{"tier":"fast"}')).toBeNull();
  for (const bad of ["6", "0", "2.5"]) expect(parseLadder(`{"family":"chat","complexity":${bad},"confidence":0.9,"reason":"x"}`)).toBeNull();
  expect(parseLadder('{"family":"writing","complexity":2,"confidence":0.9,"reason":"x"}')).toBeNull();
  expect(parseLadder('{"family":"chat","complexity":2,"confidence":1.4,"reason":"x"}')).toEqual({ family: "chat", score: 2, confidence: null, reason: "x" });
});

test("LADDER_PROMPT_VERSION is 8 hex chars, pinned: a wording change is a deliberate new version", () => {
  expect(LADDER_PROMPT_VERSION).toMatch(/^[0-9a-f]{8}$/);
  expect(LADDER_PROMPT_VERSION).toBe("0cd38e39");
});

test("classifyLadder: a failing call → null, never a throw", async () => {
  const own = { catalog: { resolve: () => { throw new Error("upstream down"); } }, conversationId: "cv_commons", log: () => {} } as unknown as OwnCallDeps;
  expect(await classifyLadder(own, SMART, "hi")).toBeNull();
});

test("routeText: newest user text; image-only → empty; a <source> block counts as a document", () => {
  expect(routeText({ messages: [{ role: "system", content: "s" }, u("one"), a("x"), u("two")] })).toEqual({ text: "two", hasDocument: false });
  expect(routeText({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:" } }] }] })).toEqual({ text: "", hasDocument: false });
  expect(routeText({ messages: [u('<source id="1">doc</source>\nsummarise')] }).hasDocument).toBe(true);
  expect(routeText({ messages: [u("<attached_files>report.pdf</attached_files>\nsummarise")] }).hasDocument).toBe(true);
});

test("first message: classifier says deep → bound to the deep model, one decision row decided_by model", async () => {
  const { c, chat, served, decisions, classifierCalls } = await setup();
  try {
    expect(await chat([u("DEEP plan my move abroad")])).toBe(200);
    expect(served()).toEqual(["m-deep"]);
    expect(decisions()).toEqual([{ tier: "deep", model: "m-deep", decided_by: "model", reason: "test", confidence: 0.9 }]);
    expect(classifierCalls()).toBe(1);
    expect(c.db.prepare("select count(*) n from requests where origin = 'commons' and purpose = 'route'").get()).toEqual({ n: 1 });
  } finally {
    await c.close();
  }
});

test("low-confidence fast → balanced (Amendment A §10.1); confident fast → fast", async () => {
  const { c, chat, decisions } = await setup();
  try {
    await chat([u("SHY what is 2+2")]);
    await chat([u("hello there")]);
    expect(decisions().map((d) => [d.tier, d.decided_by, d.reason.startsWith("low confidence (0.4)")])).toEqual([["balanced", "model", true], ["fast", "model", false]]);
  } finally {
    await c.close();
  }
});

test("classifier timeout → rules tier, decided_by rules, route.classifier_failed logged, request still 200", async () => {
  const { c, chat, served, decisions } = await setup();
  try {
    const t0 = Date.now();
    expect(await chat([u("SLOW hi")])).toBe(200);
    expect(Date.now() - t0).toBeLessThan(800);
    expect(served()).toEqual(["m-fast"]); // rule:short
    expect(decisions()).toEqual([{ tier: "fast", model: "m-fast", decided_by: "rules", reason: "rule:short", confidence: null }]);
    expect(c.logs.map((l) => l.code)).toContain("route.classifier_failed");
  } finally {
    await c.close();
  }
});

test("classifier tier without a model (code, none configured for openai here is gpt-5-codex) is used; a tier with none falls to rules", async () => {
  const { c, chat, decisions } = await setup();
  try {
    await chat([u("CODE fix this")]);
    expect(decisions()[0]).toMatchObject({ tier: "code", model: "gpt-5-codex", decided_by: "model" });
  } finally {
    await c.close();
  }
});

test("side calls (### Task:) never classify and never bind", async () => {
  const { c, chat, decisions, classifierCalls } = await setup();
  try {
    await chat([u("### Task:\nGenerate a title for the chat")]);
    expect(classifierCalls()).toBe(0);
    expect(decisions()).toEqual([]);
    expect(c.db.prepare("select count(*) n from conversations where bound_model is not null").get()).toEqual({ n: 0 });
  } finally {
    await c.close();
  }
});

test("later turns: no classifier call; a long message upgrades fast → deep once; never again after", async () => {
  const { c, chat, served, decisions, classifierCalls } = await setup();
  try {
    await chat([u("hello there")]);
    await chat([u("hello there"), a("hi"), u("thanks")]);
    await chat([u("hello there"), a("hi"), u("thanks"), a("ok"), u("x".repeat(2500))]);
    await chat([u("hello there"), a("hi"), u("thanks"), a("ok"), u("x".repeat(2500)), a("ok"), u("y".repeat(2500))]);
    expect(classifierCalls()).toBe(1);
    expect(served()).toEqual(["m-fast", "m-fast", "m-deep", "m-deep"]);
    expect(decisions().map((d) => d.decided_by)).toEqual(["model", "upgrade"]);
  } finally {
    await c.close();
  }
});

test("regenerate (same newest text again) upgrades fast → balanced with decided_by signal and a route.signal event", async () => {
  const { c, chat, served, decisions } = await setup();
  try {
    await chat([u("hello there")]);
    await chat([u("hello there")]);
    expect(served()).toEqual(["m-fast", "m-bal"]);
    expect(decisions().map((d) => [d.tier, d.decided_by, d.reason])).toEqual([["fast", "model", "test"], ["balanced", "signal", "regenerate"]]);
    expect(c.events().filter((e) => e.code === "route.signal").map((e) => JSON.parse(e.json))).toEqual([{ kind: "regenerate", bound_tier: "fast", upgraded: true }]);
  } finally {
    await c.close();
  }
});

test("a correction turn ('לא נכון') upgrades once; a second correction records the event only", async () => {
  const { c, chat, served } = await setup();
  try {
    await chat([u("hello there")]);
    await chat([u("hello there"), a("hi"), u("לא נכון")]);
    await chat([u("hello there"), a("hi"), u("לא נכון"), a("sorry"), u("wrong again")]);
    expect(served()).toEqual(["m-fast", "m-bal", "m-bal"]);
    expect(c.events().filter((e) => e.code === "route.signal").map((e) => JSON.parse(e.json).upgraded)).toEqual([true, false]); // the second is recorded, not re-bound
  } finally {
    await c.close();
  }
});

test("over daily_cap_usd: a new chat binds fast, decided_by cap, no classifier call, one route.cap_reached", async () => {
  const { c, chat, decisions, classifierCalls } = await setup({ ...SMART, daily_cap_usd: 0 });
  try {
    await chat([u("DEEP one")]);
    await chat([u("DEEP two")]);
    expect(classifierCalls()).toBe(0);
    expect(decisions().map((d) => [d.tier, d.decided_by])).toEqual([["fast", "cap"], ["fast", "cap"]]);
    expect(c.events().filter((e) => e.code === "route.cap_reached").length).toBe(1);
  } finally {
    await c.close();
  }
});

test("routing.smart false and a named model: no classifier call, today's pick (balanced)", async () => {
  const { c, chat, served, decisions, classifierCalls } = await setup({ ...SMART, smart: false });
  try {
    await chat([u("DEEP plan")]);
    await chat([u("DEEP other")], "m-fast");
    expect(served()).toEqual(["m-bal", "m-fast"]);
    expect(classifierCalls()).toBe(0);
    expect(decisions()).toEqual([]);
  } finally {
    await c.close();
  }
});

test("smart routing throws (route_decisions dropped) → route.smart_failed and today's pick serves", async () => {
  const { c, chat, served } = await setup();
  try {
    c.db.exec("drop table route_decisions");
    expect(await chat([u("DEEP plan")])).toBe(200);
    expect(served()).toEqual(["m-bal"]);
    expect(c.logs.map((l) => l.code)).toContain("route.smart_failed");
  } finally {
    await c.close();
  }
});

test("explore 1: a new chat binds another model of the tier within explore_max_ratio (5x) of its first, never one over it; reason starts explore;", async () => {
  const models: ModelEntry[] = [...MODELS, { name: "m-bal-pricey", provider: "openai", tier: "balanced", price: { in: 10, out: 40 } }, { name: "m-bal-cheap", provider: "openai", tier: "balanced", price: { in: 0.5, out: 2 } }];
  const { c, chat, served, decisions } = await setup({ ...SMART, explore: 1 }, models);
  try {
    await chat([u("SHY one")]);
    await chat([u("SHY two")]);
    expect(served()).toEqual(["m-bal-cheap", "m-bal-cheap"]);
    expect(decisions().map((d) => [d.tier, d.model, d.reason.startsWith("explore; low confidence")])).toEqual([["balanced", "m-bal-cheap", true], ["balanced", "m-bal-cheap", true]]);
  } finally {
    await c.close();
  }
});

test("explore 0 (or unset): always the tier's first model", async () => {
  const models: ModelEntry[] = [...MODELS, { name: "m-bal-cheap", provider: "openai", tier: "balanced", price: { in: 0.5, out: 2 } }];
  const { c, chat, served } = await setup({ ...SMART, explore: 0 }, models);
  try {
    await chat([u("SHY one")]);
    expect(served()).toEqual(["m-bal"]);
  } finally {
    await c.close();
  }
});

test("a resend while the first answer is still running (a client retry) is not a regenerate", async () => {
  const { c, chat, decisions } = await setup();
  try {
    const first = chat([u("LAGANS hello")]);
    await new Promise((r) => setTimeout(r, 200));
    await Promise.all([first, chat([u("LAGANS hello")])]);
    expect(decisions().map((d) => d.decided_by)).toEqual(["model"]);
    expect(c.events().filter((e) => e.code === "route.signal")).toEqual([]);
  } finally {
    await c.close();
  }
});

// Routing ladder (Task 5). The ladder classifier answers "@family/score/confidence …" literally; any other text is unreadable (rules decide).
// Math.random is spied: the server passes no deps.random, and decideLadder draws with `deps.random ?? Math.random` at call time.
const LADDER: Config["routing"] = { ...SMART, classifier: "cls", ladder: true };
const L = (name: string, family: ModelEntry["family"], rung: ModelEntry["rung"], provider = "openai"): ModelEntry => ({ name, provider, tier: "deep", family, rung });
const LADDER_MODELS: ModelEntry[] = [
  { name: "cls", provider: "openai", tier: "fast" }, { name: "m-bal", provider: "openai", tier: "balanced" },
  L("a1", "chat", 1), L("a2", "chat", 1), L("s1", "chat", 3), L("c1", "code", 1), L("d1", "deep", 3),
];
const ladderReply = (b: Obj) => {
  if (b.messages?.[0]?.content !== LADDER_SYSTEM) return String(b.messages?.at(-1)?.content ?? "").startsWith("LAGANS") ? { delayMs: 600 } : undefined;
  const m = /^@(\w+)\/(\d)\/([\d.]+)/.exec(b.messages[1].content);
  return { content: [{ role: "assistant", content: m ? `{"family":"${m[1]}","complexity":${m[2]},"confidence":${m[3]},"reason":"test"}` : "no idea" }] };
};
async function ladder(draw: number, routing: Config["routing"] = LADDER, models: ModelEntry[] = LADDER_MODELS) {
  const spy = vi.spyOn(Math, "random").mockReturnValue(draw);
  const c = await startCommons([ANSWER], { clients: CLIENTS, models, aliases: { "commons-auto": { pick: "balanced" } }, routing, reply: ladderReply });
  const chat = async (messages: Obj[]) => {
    const r = await fetch(`${c.base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ model: "commons-auto", messages, stream: false }) });
    await r.text();
    return r.status;
  };
  const served = () => (c.db.prepare("select served_model from requests where origin = 'client' order by rowid").all() as Obj[]).map((r) => r.served_model);
  const rows = () => c.db.prepare("select tier, model, decided_by, family, score, rung, pool, pick, classifier_model, classifier_prompt from route_decisions order by rowid").all() as Obj[];
  const classifierCalls = () => c.mock.calls.filter((x) => (x.body as Obj).messages?.[0]?.content === LADDER_SYSTEM).length;
  const signals = () => c.events().filter((e) => e.code === "route.signal").map((e) => JSON.parse(e.json));
  return { c, chat, served, rows, classifierCalls, signals, close: async () => { spy.mockRestore(); await c.close(); } };
}

test("rungOf: 1-2 → 1, 3-4 → 2, 5 → 3; deep → 3; low or missing confidence → +1, capped at 3", () => {
  expect([1, 2, 3, 4, 5].map((s) => rungOf("chat", s, 0.9, 0.7))).toEqual([1, 1, 2, 2, 3]);
  expect([1, 5].map((s) => rungOf("deep", s, 0.9, 0.7))).toEqual([3, 3]);
  expect([1, 3, 5].map((s) => rungOf("code", s, 0.5, 0.7))).toEqual([2, 3, 3]);
  expect(rungOf("chat", 1, null, 0.7)).toBe(2);
  expect(rungOf("chat", 1, 0.7, 0.7)).toBe(1);
});

test("ladder: score 1 picks randomly in chat rung 1", async () => {
  const t = await ladder(0.6);
  try {
    expect(await t.chat([u("@chat/1/0.9 hi")])).toBe(200);
    expect(t.served()).toEqual(["a2"]);
    expect(t.rows()).toEqual([{ tier: "fast", model: "a2", decided_by: "model", family: "chat", score: 1, rung: 1, pool: '["a1","a2"]', pick: "random", classifier_model: "cls", classifier_prompt: LADDER_PROMPT_VERSION }]);
  } finally {
    await t.close();
  }
});

test("ladder: empty rung steps up", async () => {
  const t = await ladder(0);
  try {
    await t.chat([u("@chat/3/0.9 explain this")]);
    expect(t.rows().map((r) => [r.model, r.rung, r.pick, r.tier])).toEqual([["s1", 3, "stepped_up", "deep"]]);
  } finally {
    await t.close();
  }
});

test("ladder: low confidence adds a rung", async () => {
  const t = await ladder(0);
  try {
    await t.chat([u("@chat/2/0.5 unsure")]);
    expect(t.rows().map((r) => [r.model, r.score, r.rung, r.pick])).toEqual([["s1", 2, 3, "stepped_up"]]); // rung 1 + 1 = 2, empty → 3
  } finally {
    await t.close();
  }
});

test("ladder: the low-confidence reason only when the bump raised the rung", async () => {
  const t = await ladder(0);
  try {
    await t.chat([u("@chat/2/0.5 unsure, small")]); // rung 1 → 2
    await t.chat([u("@chat/5/0.5 unsure, hard")]); // already rung 3: nothing raised
    const reasons = (t.c.db.prepare("select reason from route_decisions order by rowid").all() as Obj[]).map((r) => r.reason);
    expect(reasons).toEqual(["low confidence (0.5): test", "test"]);
  } finally {
    await t.close();
  }
});

test("ladder: deep always rung 3", async () => {
  const t = await ladder(0);
  try {
    await t.chat([u("@deep/1/0.9 think")]);
    expect(t.rows().map((r) => [r.model, r.family, r.score, r.rung, r.pick, r.tier])).toEqual([["d1", "deep", 1, 3, "only", "deep"]]);
  } finally {
    await t.close();
  }
});

test("ladder: classifier null → rules mapping; code rungs 2 and 3 empty → today's M11 pick, no ladder row", async () => {
  const t = await ladder(0);
  try {
    await t.chat([u("fix this bug")]);
    expect(t.classifierCalls()).toBe(1);
    expect(t.c.logs.map((l) => l.code)).toContain("route.classifier_failed");
    expect(t.served()).toEqual(["m-bal"]);
    expect(t.rows()).toEqual([]);
  } finally {
    await t.close();
  }
});

test("ladder: no candidate for the format falls back to M11 (Review Focus 1)", async () => {
  const anthropicOnly = LADDER_MODELS.map((m) => (m.family ? { ...m, provider: "anthropic" } : m));
  const t = await ladder(0, LADDER, anthropicOnly);
  try {
    await t.chat([u("@chat/1/0.9 hi")]);
    expect(t.served()).toEqual(["m-bal"]); // route(): the alias pick for an openai client
    expect(t.rows()).toEqual([]);
  } finally {
    await t.close();
  }
});

test("ladder: correction upgrades one rung", async () => {
  const t = await ladder(0);
  try {
    await t.chat([u("@chat/1/0.9 hello")]);
    await t.chat([u("@chat/1/0.9 hello"), a("hi"), u("wrong")]);
    await t.chat([u("@chat/1/0.9 hello"), a("hi"), u("wrong"), a("sorry"), u("wrong")]);
    expect(t.served()).toEqual(["a1", "s1", "s1"]);
    expect(t.rows().map((r) => [r.model, r.decided_by, r.family, r.rung, r.pick, r.score])).toEqual([["a1", "model", "chat", 1, "random", 1], ["s1", "signal", "chat", 3, "stepped_up", null]]);
    expect(t.signals().map((s) => s.upgraded)).toEqual([true, false]);
    expect(t.classifierCalls()).toBe(1);
  } finally {
    await t.close();
  }
});

test("ladder: cap binds chat rung 1 even for deep text", async () => {
  const t = await ladder(0.6, { ...LADDER, daily_cap_usd: 0 });
  try {
    await t.chat([u("analyze and compare these designs")]);
    expect(t.classifierCalls()).toBe(0);
    expect(t.rows().map((r) => [r.model, r.decided_by, r.family, r.rung, r.score])).toEqual([["a2", "cap", "chat", 1, null]]);
  } finally {
    await t.close();
  }
});

test("ladder: rules upgrade only upward", async () => {
  const t = await ladder(0, LADDER, [...LADDER_MODELS, L("c2", "code", 2)]);
  try {
    await t.chat([u("@chat/1/0.9 hi there")]);
    await t.chat([u("@chat/1/0.9 hi there"), a("hello"), u("fix this bug")]); // rules: code → code/2, 2 > 1
    await t.chat([u("@chat/5/0.9 big question")]);
    await t.chat([u("@chat/5/0.9 big question"), a("answer"), u("hi")]); // rules: fast → chat/1, not above 3
    expect(t.served()).toEqual(["a1", "c2", "s1", "s1"]);
    expect(t.rows().map((r) => [r.model, r.decided_by, r.family, r.rung, r.tier])).toEqual([["a1", "model", "chat", 1, "fast"], ["c2", "upgrade", "code", 2, "code"], ["s1", "model", "chat", 3, "deep"]]);
  } finally {
    await t.close();
  }
});

test("ladder: upgrade with no model above stays", async () => {
  const t = await ladder(0);
  try {
    await t.chat([u("@code/1/0.9 rename a var")]);
    await t.chat([u("@code/1/0.9 rename a var"), a("done"), u("wrong")]);
    expect(t.served()).toEqual(["c1", "c1"]);
    expect(t.rows().map((r) => r.model)).toEqual(["c1"]);
    expect(t.signals()).toEqual([{ kind: "correction", bound_tier: "fast", upgraded: false }]);
  } finally {
    await t.close();
  }
});

test("ladder off: M11 unchanged", async () => {
  const { c, chat, served } = await setup({ ...SMART, ladder: false });
  try {
    await chat([u("DEEP plan my move abroad")]);
    expect(served()).toEqual(["m-deep"]);
    expect(c.db.prepare("select tier, family, rung, pick from route_decisions").all()).toEqual([{ tier: "deep", family: null, rung: null, pick: null }]);
  } finally {
    await c.close();
  }
});

// Jev router Task 4: the pool and the pick, only with routing.jev
const JEV_CFG = { key: "k-test-jev-0001", model: "jev-1.14.0", url: "http://127.0.0.1:1/v1/systemone", timeout_ms: 200, max_chars: 6000, context_turns: 4, context_chars: 400,
  price_in_per_mtok: 0.042, small_p: 0.6, min_confidence: 0.5, strong_p: 0.35, opener_p: 0.7, turn_checks: true };
const testCatalog = (models: ModelEntry[]) => new Catalog({ providers: { openai: { kind: "openai", key: "k" } }, models, aliases: {}, defaults: {} } as unknown as Config);
const names = (p: { pool: { model: string }[] }) => p.pool.map((r) => r.model);

test("ladderPool: without opts unchanged (empty rung steps up, borrowed false)", () => {
  const cat = testCatalog(LADDER_MODELS);
  expect({ ...ladderPool(cat, "chat", 2, "openai"), pool: undefined }).toEqual({ pool: undefined, rung: 3, stepped: true, borrowed: false });
  expect(names(ladderPool(cat, "chat", 2, "openai"))).toEqual(["s1"]);
  expect(names(ladderPool(cat, "deep", 1, "openai"))).toEqual(["d1"]); // chat/1 has models, but no borrowing without opts
});

test("ladderPool borrow: empty deep/2 borrows chat/2 before stepping to deep/3; empty chat/3 borrows deep/3; broken models are left out unless that empties every rung", () => {
  const cat = testCatalog([L("a1", "chat", 1), L("b1", "chat", 2), L("b2", "chat", 2), L("c3", "code", 3), L("d3", "deep", 3)]);
  const deep2 = ladderPool(cat, "deep", 2, "openai", { borrow: true });
  expect([names(deep2), deep2.rung, deep2.stepped, deep2.borrowed]).toEqual([["b1", "b2"], 2, false, true]);
  const chat3 = ladderPool(cat, "chat", 3, "openai", { borrow: true });
  expect([names(chat3), chat3.rung, chat3.borrowed]).toEqual([["d3"], 3, true]); // deep before code
  const own = ladderPool(cat, "chat", 2, "openai", { borrow: true });
  expect([names(own), own.borrowed]).toEqual([["b1", "b2"], false]);
  expect(names(ladderPool(cat, "chat", 2, "openai", { borrow: true, broken: new Set(["b1"]) }))).toEqual(["b2"]);
  const allBroken = ladderPool(cat, "code", 3, "openai", { borrow: true, broken: new Set(["c3", "d3"]) });
  expect([names(allBroken), allBroken.borrowed]).toEqual([["c3"], false]); // every rung empty without them → the walk again, broken allowed
});

test("brokenModels: two retry-never errors in 24 h and no later success → broken; a later success or errors older than 24 h → not broken; retry backoff errors never count", () => {
  const db = openDb(":memory:");
  db.exec("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv', 'k', 'other', '2026-11-26T00:00:00Z', '2026-11-26T00:00:00Z')");
  let seq = 0;
  const req = (model: string, at: string, retry?: "never" | "backoff", origin = "client") =>
    db.prepare("insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, duration_ms, error_json) values (?, 'cv', ?, ?, 'chat', ?, 'commons-auto', ?, 'p', 0, 1, ?)")
      .run(`rq${++seq}`, seq, at, origin, model, retry ? JSON.stringify({ code: "upstream.http_400", owner: "provider", retry, message: "x" }) : null);
  req("bad", "2026-11-26T08:00:00Z", "never"); req("bad", "2026-11-26T09:00:00Z", "never");
  req("healed", "2026-11-26T08:00:00Z", "never"); req("healed", "2026-11-26T09:00:00Z", "never"); req("healed", "2026-11-26T09:30:00Z");
  req("old", "2026-11-24T08:00:00Z", "never"); req("old", "2026-11-24T09:00:00Z", "never");
  req("flaky", "2026-11-26T08:00:00Z", "backoff"); req("flaky", "2026-11-26T09:00:00Z", "backoff");
  req("once", "2026-11-26T09:00:00Z", "never");
  req("side", "2026-11-26T08:00:00Z", "never", "commons"); req("side", "2026-11-26T09:00:00Z", "never", "commons");
  expect([...brokenModels(db, "2026-11-26T10:00:00.000Z")]).toEqual(["bad"]);
});

test("pickWeighted: explore draw → uniform; otherwise the cheaper model wins in proportion (pool prices 1 and 9, draw 0.85 → the cheap one, draw 0.95 → the dear one); unpriced gets the smallest weight", () => {
  const cat = testCatalog([L("cheap", "chat", 2), L("dear", "chat", 2), L("free", "chat", 2), L("anon", "chat", 2)]);
  const [cheap, dear, free, anon] = cat.onRung("chat", 2, "openai");
  const prices: Record<string, { in?: number; out?: number }> = { cheap: { in: 0.2, out: 0.8 }, dear: { in: 3, out: 6 }, free: { in: 0, out: 0 } };
  const price = (m: string) => prices[m];
  const seq = (...xs: number[]) => () => xs.shift()!;
  expect(pickWeighted([cheap!, dear!], price, seq(0.1, 0.99), 0.2)).toEqual({ model: dear, weighting: "uniform" });
  expect(pickWeighted([cheap!, dear!], price, () => 0.85, 0.2)).toEqual({ model: cheap, weighting: "price" });
  expect(pickWeighted([cheap!, dear!], price, () => 0.95, 0.2)).toEqual({ model: dear, weighting: "price" });
  // weights: cheap 1, dear 1/9, anon = the smallest priced weight (1/9); free counts as 0.01 → 100
  expect(pickWeighted([cheap!, dear!, anon!], price, seq(0.5, (1 + 1 / 9 + 0.5 / 9) / (1 + 2 / 9)), 0.2).model).toBe(anon);
  expect(pickWeighted([cheap!, free!], price, seq(0.5, 0.5), 0.2).model).toBe(free);
  expect(pickWeighted([anon!], price, seq(0.5, 0.3), 0.2)).toEqual({ model: anon, weighting: "price" }); // none priced → weight 1
});

test("jev set: a ladder first message (classifier fallback answer) binds through borrow + weighting and the decision row records weighting and borrowed", async () => {
  const models: ModelEntry[] = [
    { name: "cls", provider: "openai", tier: "fast" }, { name: "m-bal", provider: "openai", tier: "balanced" },
    { ...L("b-dear", "chat", 2), price: { in: 3, out: 6 } }, { ...L("b-cheap", "chat", 2), price: { in: 0.2, out: 0.8 } }, L("c3", "code", 3),
  ];
  const t = await ladder(0.5, { ...LADDER, explore: 0.2, jev: JEV_CFG }, models);
  try {
    expect(await t.chat([u("@code/3/0.9 fix my loop")])).toBe(200);
    expect(t.c.db.prepare("select model, family, rung, borrowed, weighting from route_decisions").all()).toEqual([{ model: "b-cheap", family: "code", rung: 2, borrowed: 1, weighting: "price" }]);
    expect(t.served()).toEqual(["b-cheap"]);
  } finally {
    await t.close();
  }
});
