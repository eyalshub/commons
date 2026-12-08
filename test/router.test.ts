import { test, expect } from "vitest";
import { Catalog } from "../src/catalog.ts";
import type { Config, ModelEntry } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { AUTO_ALIAS, BINDING_TTL_MS, bind, latestDecision, readAgentAsked, recordDecision, recordJudgment, route, setJudgmentActed, unbindFailed } from "../src/router.ts";
import { JEV_PROMPT_VERSION } from "../src/jev.ts";

const SONNET: ModelEntry = { name: "claude-sonnet-5", provider: "anthropic", tier: "balanced" };
const OPUS: ModelEntry = { name: "claude-opus-5", provider: "anthropic", tier: "balanced" };

function catalog(models: ModelEntry[], providers: Config["providers"] = { anthropic: { kind: "anthropic", key: "a" } }): Catalog {
  return new Catalog({
    port: 0, data_dir: "/tmp/commons",
    providers,
    models,
    aliases: { [AUTO_ALIAS]: { pick: "balanced" } },
    defaults: { anthropic: "anthropic" },
    memory: { enabled: false, quiet_minutes: 15, judge_model: "x", reflection_model: "x", max_memories_per_pass: 5, inject_limit: 5, inject_budget_bytes: 32768, withheld_tools: [] },
    trajectory: { store_bodies: "full", mask_secrets: true },
    clients: {}, require_token: false, timezone: "UTC", listen_extra: [], dashboard: { thresholds: {}, daily_spend_cap_usd: 1, storage_warn_gb: 10 }, discovery: { refresh_hours: 6 }, routing: { fallback: true }, tools: { reach: { enabled: false, command: "agent-reach", timeout_s: 60, max_chars: 20000, concurrency: 4 }, cookbook: { enabled: false, db: "", max_chars: 20000 } }, measure: { tool_result_warn_chars: 30000, search_tools: ["search_web"], baselines_dir: "docs/notes/baselines", review_model: null, review_max_chars: 12000 },
  } as Config);
}

const T0 = "2026-10-21T10:00:00.000Z";
const later = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();

function setup(bound: string | null = null, boundAt: string | null = null) {
  const db = openDb(":memory:");
  db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at, bound_model, bound_at) values ('cv_1', 'k', 'claude_code', ?, ?, ?, ?)").run(T0, T0, bound, boundAt);
  const binding = () => db.prepare("select bound_model, bound_at from conversations where id = 'cv_1'").get();
  return { db, binding };
}
const auto = (now: string) => ({ name: AUTO_ALIAS, format: "anthropic" as const, conversationId: "cv_1", now });

test("a non-auto name resolves statelessly and leaves bound_model untouched", () => {
  const { db, binding } = setup("claude-opus-5", T0);
  const r = route(db, catalog([SONNET, OPUS]), { name: "claude-sonnet-5", format: "anthropic", conversationId: "cv_1", now: later(1000) });
  expect(r).toMatchObject({ resolved: { model: "claude-sonnet-5", source: "catalog" }, switchedFrom: null });
  expect(binding()).toEqual({ bound_model: "claude-opus-5", bound_at: T0 });
});

test("first commons-auto request binds the tier pick; bound_at = now; switchedFrom null", () => {
  const { db, binding } = setup();
  const r = route(db, catalog([SONNET, OPUS]), auto(T0));
  expect(r).toMatchObject({ resolved: { requested: AUTO_ALIAS, model: "claude-sonnet-5", source: "alias" }, switchedFrom: null });
  expect(binding()).toEqual({ bound_model: "claude-sonnet-5", bound_at: T0 });
});

test("a later request keeps the bound model after the catalog gains a new first-of-tier model, and slides bound_at", () => {
  const { db, binding } = setup("claude-sonnet-5", T0);
  const r = route(db, catalog([OPUS, SONNET]), auto(later(BINDING_TTL_MS)));
  expect(r).toMatchObject({ resolved: { requested: AUTO_ALIAS, model: "claude-sonnet-5", source: "alias" }, switchedFrom: null });
  expect(binding()).toEqual({ bound_model: "claude-sonnet-5", bound_at: later(BINDING_TTL_MS) });
});

test("bound model removed from the catalog → re-pick, switchedFrom = the old name", () => {
  const { db, binding } = setup("claude-sonnet-4", T0);
  const r = route(db, catalog([OPUS]), auto(later(1000)));
  expect(r).toMatchObject({ resolved: { model: "claude-opus-5" }, switchedFrom: "claude-sonnet-4" });
  expect(binding()).toEqual({ bound_model: "claude-opus-5", bound_at: later(1000) });
});

test("binding idle 25 h → re-pick; same model → switchedFrom null; other model → switchedFrom set", () => {
  const h25 = later(25 * 3_600_000);
  const same = setup("claude-sonnet-5", T0);
  expect(route(same.db, catalog([SONNET, OPUS]), auto(h25))).toMatchObject({ resolved: { model: "claude-sonnet-5" }, switchedFrom: null });
  expect(same.binding()).toEqual({ bound_model: "claude-sonnet-5", bound_at: h25 });
  const other = setup("claude-sonnet-5", T0);
  expect(route(other.db, catalog([OPUS, SONNET]), auto(h25))).toMatchObject({ resolved: { model: "claude-opus-5" }, switchedFrom: "claude-sonnet-5" });
});

test("unbindFailed: 400/401/402/403/404 from the bound model drop the binding; 429, 500, or another model's failure keep it", () => {
  for (const status of [400, 401, 402, 403, 404]) {
    const { db, binding } = setup("claude-sonnet-5", T0);
    expect(unbindFailed(db, "cv_1", "claude-sonnet-5", status)).toBe(true);
    expect(binding()).toEqual({ bound_model: null, bound_at: null });
  }
  for (const status of [429, 500, 503]) {
    const { db, binding } = setup("claude-sonnet-5", T0);
    expect(unbindFailed(db, "cv_1", "claude-sonnet-5", status)).toBe(false);
    expect(binding()).toEqual({ bound_model: "claude-sonnet-5", bound_at: T0 });
  }
  const { db, binding } = setup("claude-sonnet-5", T0);
  expect(unbindFailed(db, "cv_1", "claude-opus-5", 401)).toBe(false); // a fallback model failed, not the bound one
  expect(binding()).toEqual({ bound_model: "claude-sonnet-5", bound_at: T0 });
});

test("bind with a stale old value changes nothing and returns the current bound model (Review Focus 1)", () => {
  const { db, binding } = setup();
  expect(bind(db, "cv_1", null, "claude-sonnet-5", T0)).toBe("claude-sonnet-5");
  expect(bind(db, "cv_1", null, "claude-opus-5", later(1))).toBe("claude-sonnet-5");
  expect(binding()).toEqual({ bound_model: "claude-sonnet-5", bound_at: T0 });
});

test("route on a missing conversation row throws", () => {
  const { db } = setup();
  expect(() => route(db, catalog([SONNET]), { ...auto(T0), conversationId: "cv_none" })).toThrow("conversation cv_none not found");
  expect(() => bind(db, "cv_none", null, "claude-sonnet-5", T0)).toThrow("conversation cv_none not found");
});

test("an openai client on an anthropic-kind binding gets the stateless pick and leaves the binding (D1 = A)", () => {
  const { db, binding } = setup("claude-sonnet-5", T0);
  const cat = catalog([SONNET, { name: "gpt-5", provider: "openai", tier: "balanced" }], {
    anthropic: { kind: "anthropic", key: "a" },
    openai: { kind: "openai", key: "o" },
  } as Config["providers"]);
  const r = route(db, cat, { ...auto(later(1000)), format: "openai" });
  expect(r).toMatchObject({ resolved: { requested: AUTO_ALIAS, model: "gpt-5", source: "alias" }, switchedFrom: null });
  expect(binding()).toEqual({ bound_model: "claude-sonnet-5", bound_at: T0 });
});

test("an anthropic client on a conversation bound to an openai-kind model keeps and slides the binding", () => {
  const { db, binding } = setup("gpt-5", T0);
  const cat = catalog([SONNET, { name: "gpt-5", provider: "openai", tier: "balanced" }], {
    anthropic: { kind: "anthropic", key: "a" },
    openai: { kind: "openai", key: "o" },
  } as Config["providers"]);
  const r = route(db, cat, auto(later(1000)));
  expect(r).toMatchObject({ resolved: { requested: AUTO_ALIAS, model: "gpt-5", providerName: "openai", source: "alias" }, switchedFrom: null });
  expect(binding()).toEqual({ bound_model: "gpt-5", bound_at: later(1000) });
});

test("recordJudgment stores an ok result's answers as columns and JSON (family_p, p) and a failed one with ok 0, error code, null answers; no column holds message text", () => {
  const { db } = setup();
  const answer = { model: "jev-1.14.0", family: "code" as const, familyP: { chat: 0.1, code: 0.8, deep: 0.1 }, p: [0.1, 0.2, 0.4, 0.2, 0.1] as [number, number, number, number, number],
    score: 3, confidence: 0.6, opener: 0.05, cheapFails: 0.3, newTask: 0.2, inputTokens: 1200, costUsd: 0.0000504 };
  const ok = recordJudgment(db, { conversationId: "cv_1", at: T0, kind: "turn", result: { ok: true, answer, ms: 190 }, rung: 2, boundRung: 1, acted: "none" });
  expect(ok).toMatch(/^rj_[0-9a-f]{16}$/);
  setJudgmentActed(db, ok, "upgrade");
  const failed = recordJudgment(db, { conversationId: "cv_1", at: later(1), kind: "first", result: { ok: false, error: "jev.timeout", ms: 1001 }, rung: null, boundRung: null, acted: "failed" });
  expect(db.prepare("select * from route_judgments order by at").all()).toEqual([
    { id: ok, conversation_id: "cv_1", at: T0, kind: "turn", model: "jev-1.14.0", prompt: JEV_PROMPT_VERSION, ok: 1, error: null, ms: 190, input_tokens: 1200, cost_usd: 0.0000504,
      family: "code", family_p: '{"chat":0.1,"code":0.8,"deep":0.1}', p: "[0.1,0.2,0.4,0.2,0.1]", score: 3, confidence: 0.6, opener: 0.05, cheap_fails: 0.3, new_task: 0.2, rung: 2, bound_rung: 1, acted: "upgrade" },
    { id: failed, conversation_id: "cv_1", at: later(1), kind: "first", model: null, prompt: JEV_PROMPT_VERSION, ok: 0, error: "jev.timeout", ms: 1001, input_tokens: null, cost_usd: null,
      family: null, family_p: null, p: null, score: null, confidence: null, opener: null, cheap_fails: null, new_task: null, rung: null, bound_rung: null, acted: "failed" },
  ]);
});

test("recordDecision/latestDecision round-trip judgmentId, provisional, weighting, borrowed", () => {
  const { db } = setup();
  const d = { conversationId: "cv_1", at: T0, tier: "fast" as const, model: "a1", decidedBy: "model" as const, reason: "opener (0.98)", confidence: null,
    family: "chat" as const, score: null, rung: 1 as const, pool: ["a1"], pick: "only" as const, judgmentId: "rj_1", provisional: true, weighting: "price" as const, borrowed: false };
  recordDecision(db, d);
  expect(latestDecision(db, "cv_1")).toEqual({ id: expect.any(String), ...d });
  expect(db.prepare("select provisional, borrowed, weighting from route_decisions").get()).toEqual({ provisional: 1, borrowed: 0, weighting: "price" });
});

test("recordDecision round-trips ladder fields; an M11 decision reads back without them", () => {
  const { db } = setup();
  recordDecision(db, { conversationId: "cv_1", at: T0, tier: "fast", model: "m11", decidedBy: "model", reason: "r", confidence: 0.9 });
  expect(latestDecision(db, "cv_1")).toEqual({ id: expect.any(String), conversationId: "cv_1", at: T0, tier: "fast", model: "m11", decidedBy: "model", reason: "r", confidence: 0.9 });
  const d = { conversationId: "cv_1", at: later(1), tier: "balanced" as const, model: "a2", decidedBy: "model" as const, reason: "r", confidence: 0.8, classifierRequestId: "rq_1",
    family: "chat" as const, score: 3, rung: 2 as const, pool: ["a1", "a2"], pick: "random" as const, classifierModel: "cls", classifierPrompt: "0cd38e39" };
  recordDecision(db, d);
  expect(latestDecision(db, "cv_1")).toEqual({ id: expect.any(String), ...d });
  expect(db.prepare("select pool from route_decisions where model = 'a2'").get()).toEqual({ pool: '["a1","a2"]' });
});

test("latestDecision reads a malformed pool as an empty one instead of throwing", () => {
  const { db } = setup();
  recordDecision(db, { conversationId: "cv_1", at: T0, tier: "fast", model: "a1", decidedBy: "model", reason: "r", confidence: null, family: "chat", score: null, rung: 1, pool: ["a1"], pick: "only" });
  db.prepare("update route_decisions set pool = '{bad'").run();
  expect(latestDecision(db, "cv_1")?.pool).toEqual([]);
});

// OpenClaw Stage B1.5: the user asks for the read agent in their own last message
const ask = (...texts: (string | unknown[])[]) => ({ model: AUTO_ALIAS, messages: texts.map((t, i) => ({ role: i % 2 ? "assistant" : "user", content: t })) });

test("readAgentAsked: @read or a /projects/ path in the last user message", () => {
  expect(readAgentAsked(ask("@read explain project X"))).toBe(true);
  expect(readAgentAsked(ask("explain this @READ"))).toBe(true);
  expect(readAgentAsked(ask("what does /projects/Foo/src/app.ts do?"))).toBe(true);
  expect(readAgentAsked(ask([{ type: "text", text: "@read list the files" }]))).toBe(true);
});

test("readAgentAsked: not for plain text, an e-mail address, or a tag only in an earlier message", () => {
  expect(readAgentAsked(ask("read the file and tell me"))).toBe(false);
  expect(readAgentAsked(ask("write to me@read.com"))).toBe(false);
  expect(readAgentAsked(ask("@read explain X", "here it is", "thanks, now a joke"))).toBe(false);
  expect(readAgentAsked({ model: AUTO_ALIAS })).toBe(false);
});
