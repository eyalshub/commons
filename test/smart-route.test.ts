import { expect, test } from "vitest";
import { CLASSIFIER_SYSTEM, classifyLadder, LADDER_PROMPT_VERSION, parseLadder, parseTier, routeText } from "../src/classify.ts";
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
