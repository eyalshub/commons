import { expect, test } from "vitest";
import { openDb } from "../src/db.ts";
import { classifierTable, graderAgreement, jevSummary, ladderTable, recentDecisions, REGRET_MIN, routeSavings } from "../src/dashboard/routing.ts";
import { JEV_PROMPT_VERSION } from "../src/jev.ts";
import { recordDecision, recordJudgment, type Acted } from "../src/router.ts";

// prices per million tokens: baseline B in 1 / out 4; fast F in 0.1 / out 0.4; classifier C in 0.1 / out 0.4
const PRICES = { B: { in: 1, out: 4 }, F: { in: 0.1, out: 0.4 }, C: { in: 0.1, out: 0.4 } };
const W = { fromIso: "2026-11-17T00:00:00.000Z", toIso: "2026-11-18T00:00:00.000Z", tz: "UTC" };

function seed(prices: Record<string, unknown> = PRICES) {
  const db = openDb(":memory:");
  db.prepare("insert into engine_runs(id, kind, started_at, version, config_hash, price_json) values ('run1', 'serve', '2026-11-17T00:00:00Z', 't', 'h', ?)").run(JSON.stringify(prices));
  let n = 0;
  const conv = (id: string) => db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values (?, ?, 'openwebui', '2026-11-17T00:00:00Z', '2026-11-17T00:00:00Z')").run(id, id);
  const row = (cv: string, at: string, model: string, input: number, output: number, origin = "client", purpose: string | null = null) => {
    const id = `rq${++n}`;
    db.prepare("insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream, usage_input, usage_output, cache_read, cache_write, duration_ms) values (?, ?, ?, ?, 'chat', ?, ?, 'commons-auto', ?, 'openai', 0, ?, ?, 0, 0, 1)")
      .run(id, cv, n, at, origin, purpose, model, input, output);
    db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values (?, 'run1', 1, 'openai')").run(id);
  };
  return { db, conv, row };
}

test("routeSavings: one routed chat with known prices → exact baseline, actual, overhead, saved, pct; rows before the first decision excluded", () => {
  const { db, conv, row } = seed();
  conv("cv1");
  row("cv1", "2026-11-17T09:00:00Z", "F", 1_000_000, 0); // before the decision: not counted
  recordDecision(db, { conversationId: "cv1", at: "2026-11-17T10:00:00Z", tier: "fast", model: "F", decidedBy: "model", reason: "r" });
  row("cv1", "2026-11-17T10:00:00Z", "C", 1_000_000, 0, "commons", "route"); // overhead $0.10
  row("cv1", "2026-11-17T10:00:01Z", "F", 2_000_000, 1_000_000); // actual 0.2 + 0.4 = $0.60; baseline 2 + 4 = $6.00
  const s = routeSavings(db, W, "B");
  expect([s.baseline_usd, s.actual_usd, s.overhead_usd].map((x) => Math.round(x! * 1e6) / 1e6)).toEqual([6, 0.6, 0.1]);
  expect(Math.round(s.saved_usd! * 1e6) / 1e6).toBe(5.3);
  expect(Math.round(s.saved_pct! * 1e4) / 1e4).toBe(0.8833);
  expect(s.tiers.fast).toEqual({ conversations: 1, actual_usd: expect.closeTo(0.6, 6) });
  expect(s.deciders.model).toBe(1);
  expect(s.days).toEqual([{ date: "2026-11-17", baseline_usd: expect.closeTo(6, 6), actual_usd: expect.closeTo(0.6, 6) }]);
});

test("routeSavings: baseline without a snapshot price → saved null with a reason", () => {
  const { db, conv, row } = seed({ F: PRICES.F });
  conv("cv1");
  recordDecision(db, { conversationId: "cv1", at: "2026-11-17T10:00:00Z", tier: "fast", model: "F", decidedBy: "model", reason: "r" });
  row("cv1", "2026-11-17T10:00:01Z", "F", 1000, 10);
  const s = routeSavings(db, W, "B");
  expect([s.baseline_usd, s.saved_usd, s.saved_pct, s.reason]).toEqual([null, null, null, "no snapshot price for B"]);
});

test("regret: per first tier and decider; n/a under 5 chats; a signal event or a later upgrade counts", () => {
  const { db, conv } = seed();
  for (let i = 1; i <= 6; i++) {
    conv(`cv${i}`);
    recordDecision(db, { conversationId: `cv${i}`, at: `2026-11-17T10:00:0${i}Z`, tier: "fast", model: "F", decidedBy: "model", reason: "r" });
  }
  recordDecision(db, { conversationId: "cv1", at: "2026-11-17T11:00:00Z", tier: "balanced", model: "B", decidedBy: "signal", reason: "regenerate" });
  db.prepare("insert into events(id, at, run_id, kind, code, conversation_id, json) values ('ev1', '2026-11-17T11:00:00Z', 'run1', 'route', 'route.signal', 'cv2', '{}')").run();
  conv("cv9");
  recordDecision(db, { conversationId: "cv9", at: "2026-11-17T10:00:00Z", tier: "deep", model: "B", decidedBy: "rules", reason: "rule:long" });
  const s = routeSavings(db, W, "B");
  expect(s.regret.by_tier).toEqual({ fast: { conversations: 6, regretted: 2, pct: 2 / 6 }, deep: { conversations: 1, regretted: 0, pct: null } });
  expect(s.regret.by_decider.rules).toEqual({ conversations: 1, regretted: 0, pct: null });
  expect(s.regret.by_model).toEqual({ F: { conversations: 6, regretted: 2, pct: 2 / 6 }, B: { conversations: 1, regretted: 0, pct: null } });
  expect(s.models.map((m) => [m.model, m.tier, m.conversations, m.explored])).toEqual([["F", "fast", 6, 0], ["B", "deep", 1, 0]]);
});

// Routing ladder Task 8: the Routing page's tables.
const LADDER_PRICES = { ...PRICES, a1: { in: 1, out: 4 }, s1: { in: 1, out: 4 } };
let seq = 0;
const ladder = (db: ReturnType<typeof seed>["db"], cv: string, at: string, model = "a1", extra: Record<string, unknown> = {}) =>
  recordDecision(db, { conversationId: cv, at, tier: "fast", model, decidedBy: "model", reason: "r", family: "chat", score: 1, rung: 1, pool: [model], pick: "only", classifierModel: "cls", classifierPrompt: "v1", ...extra });
const outcome = (db: ReturnType<typeof seed>["db"], cv: string, source: "reflection" | "judge", task: string, labelOk: number | null = 1, at = "2026-11-17T12:00:00Z") =>
  db.prepare("insert into route_outcomes(id, conversation_id, at, source, model_graded, task, label_ok) values (?, ?, ?, ?, 'a1', ?, ?)").run(`ro${++seq}`, cv, at, source, task, labelOk);

test("ladder table: success, escalation and score", () => {
  const { db, conv, row } = seed(LADDER_PRICES);
  ["done", "done", "done", "failed", "done"].forEach((task, i) => {
    const cv = `cv${i + 1}`;
    conv(cv);
    ladder(db, cv, `2026-11-17T10:00:0${i}Z`);
    row(cv, `2026-11-17T10:00:1${i}Z`, "a1", 1000, 250); // $0.001 + $0.001
    outcome(db, cv, "reflection", task);
  });
  // cv5 escalated: success 0 for a1 whatever reflection said
  recordDecision(db, { conversationId: "cv5", at: "2026-11-17T11:00:00Z", tier: "deep", model: "s1", decidedBy: "signal", reason: "regenerate", family: "chat", score: null, rung: 3, pool: ["s1"], pick: "stepped_up" });
  expect(ladderTable(db, W, 10)).toEqual([{ family: "chat", rung: 1, model: "a1", conversations: 5, graded: 5, success: 0.6, judgeSuccess: null, escalatedPct: 0.2, costPerConv: expect.closeTo(0.002, 9), tokensPerConv: 1250, score: expect.closeTo(0.58, 9) }]);
});

test("ladder table: under REGRET_MIN graded is n/a", () => {
  const { db, conv } = seed();
  for (let i = 1; i < REGRET_MIN; i++) {
    conv(`cv${i}`);
    ladder(db, `cv${i}`, `2026-11-17T10:00:0${i}Z`);
    outcome(db, `cv${i}`, "reflection", "done");
    outcome(db, `cv${i}`, "judge", "done");
  }
  expect(ladderTable(db, W, 10)).toEqual([expect.objectContaining({ conversations: REGRET_MIN - 1, graded: REGRET_MIN - 1, success: null, judgeSuccess: null, score: null })]);
});

test("classifier table groups by model and prompt version", () => {
  const { db, conv } = seed();
  for (const i of [1, 2, 3, 4, 5]) conv(`cv${i}`);
  ladder(db, "cv1", "2026-11-17T10:00:01Z");
  ladder(db, "cv2", "2026-11-17T10:00:02Z", "a1", { reason: "low confidence (0.5): unsure" });
  ladder(db, "cv3", "2026-11-17T10:00:03Z");
  ladder(db, "cv4", "2026-11-17T10:00:04Z", "a1", { classifierPrompt: "v2" });
  ladder(db, "cv5", "2026-11-17T10:00:05Z", "a1", { decidedBy: "rules", classifierModel: undefined, classifierPrompt: undefined, score: null }); // no classifier: not in the table
  outcome(db, "cv1", "reflection", "done", 1);
  outcome(db, "cv2", "reflection", "done", 0);
  outcome(db, "cv3", "reflection", "done", null);
  outcome(db, "cv1", "judge", "done", 1);
  expect(classifierTable(db, W)).toEqual([
    { classifierModel: "cls", classifierPrompt: "v1", decisions: 3, labelOkReflection: 0.5, labelOkJudge: 1, steppedByConfidencePct: 1 / 3 },
    { classifierModel: "cls", classifierPrompt: "v2", decisions: 1, labelOkReflection: null, labelOkJudge: null, steppedByConfidencePct: 0 },
  ]);
});

test("removed model keeps its rows (Review Focus 5)", () => {
  const { db, conv } = seed();
  conv("cv1");
  ladder(db, "cv1", "2026-11-17T10:00:00Z", "gone-model"); // the tables read no catalog: a model removed from commons.yaml still shows
  expect(ladderTable(db, W, 10).map((r) => r.model)).toEqual(["gone-model"]);
  expect(recentDecisions(db).map((r) => r.model)).toEqual(["gone-model"]);
});

test("no double counting", () => {
  const { db, conv, row } = seed(LADDER_PRICES);
  for (const i of [1, 2]) {
    conv(`m${i}`);
    recordDecision(db, { conversationId: `m${i}`, at: `2026-11-17T10:00:0${i}Z`, tier: "fast", model: "F", decidedBy: "model", reason: "r" });
    row(`m${i}`, `2026-11-17T10:00:1${i}Z`, "F", 1_000_000, 0); // $0.10 each
  }
  for (const i of [1, 2, 3]) {
    conv(`l${i}`);
    ladder(db, `l${i}`, `2026-11-17T10:00:0${i}Z`);
    row(`l${i}`, `2026-11-17T10:00:2${i}Z`, "a1", 1_000_000, 0); // $1 each
  }
  const s = routeSavings(db, W, "B", true);
  expect(Object.values(s.tiers).reduce((n, t) => n + t.conversations, 0)).toBe(2);
  expect(Object.values(s.deciders).reduce((n, k) => n + k, 0)).toBe(2);
  expect(Object.values(s.regret.by_tier).reduce((n, t) => n + t.conversations, 0)).toBe(2);
  expect(s.models.map((m) => m.model)).toEqual(["F"]);
  expect(s.actual_usd).toBeCloseTo(3.2, 9); // the savings still cover all five chats
  expect(s.baseline_usd).toBeCloseTo(5, 9);
  expect(ladderTable(db, W, 10)[0]!.conversations).toBe(3);
  expect(Object.values(routeSavings(db, W, "B").tiers).reduce((n, t) => n + t.conversations, 0)).toBe(5); // excludeLadder off: today's counts
});

test("grader agreement", () => {
  const { db, conv } = seed();
  const pairs = [["done", "done"], ["done", "done"], ["failed", "failed"], ["partial", "done"]];
  pairs.forEach(([r, j], i) => {
    conv(`cv${i}`);
    ladder(db, `cv${i}`, `2026-11-17T10:00:0${i}Z`);
    outcome(db, `cv${i}`, "reflection", r!);
    outcome(db, `cv${i}`, "judge", j!);
  });
  conv("cv9");
  ladder(db, "cv9", "2026-11-17T10:00:09Z");
  outcome(db, "cv9", "reflection", "done"); // no judge row: not counted
  expect(graderAgreement(db, W)).toEqual({ conversations: 4, agreeTask: 0.75, agreeLabel: 1 });
});

test("jevSummary: exact counts over seeded judgments (ok and failed rows, two prompt versions, new_task 0.85 counted, 0.75 not); null when none; routeSavings overhead_usd adds judgment cost_usd", () => {
  const { db, conv, row } = seed();
  expect(jevSummary(db, W)).toBeNull();
  conv("cv1");
  recordDecision(db, { conversationId: "cv1", at: "2026-11-17T10:00:00Z", tier: "fast", model: "F", decidedBy: "model", reason: "r" });
  row("cv1", "2026-11-17T10:00:01Z", "F", 2_000_000, 1_000_000);
  const ans = (family: "chat" | "code" | "deep", newTask: number | null) => ({ model: "jev-1.14.0", family, familyP: { chat: 0.1, code: 0.1, deep: 0.1, [family]: 0.8 }, p: [0.2, 0.2, 0.2, 0.2, 0.2] as [number, number, number, number, number],
    score: 3, confidence: 0.5, opener: 0.1, cheapFails: 0.1, newTask, inputTokens: 1000, costUsd: 0.25 });
  const j = (at: string, ms: number, result: "ok" | "failed", family: "chat" | "code" | "deep", rung: 1 | 2 | 3 | null, acted: Acted, newTask: number | null = null, kind: "first" | "turn" = "turn") =>
    recordJudgment(db, { conversationId: "cv1", at, kind, result: result === "ok" ? { ok: true, answer: ans(family, newTask), ms } : { ok: false, error: "jev.timeout", ms }, rung, boundRung: 1, acted });
  j("2026-11-17T10:00:00Z", 100, "ok", "chat", 1, "provisional", null, "first");
  j("2026-11-17T10:01:00Z", 150, "ok", "deep", 3, "rebind", null, "first");
  j("2026-11-17T10:02:00Z", 200, "ok", "deep", 3, "none", 0.85);
  j("2026-11-17T10:03:00Z", 250, "ok", "code", 2, "shadow_down", 0.75);
  j("2026-11-17T10:04:00Z", 300, "ok", "deep", 3, "upgrade", 0.9);
  j("2026-11-17T10:05:00Z", 1000, "failed", "chat", null, "failed");
  db.prepare("update route_judgments set prompt = 'oldver01' where ms = 100").run();
  j("2026-11-18T10:00:00Z", 5, "ok", "chat", 1, "bind"); // outside the window
  expect(jevSummary(db, W)).toEqual({
    calls: 6, failures: 1, p50_ms: 200, p90_ms: 1000, cost_usd: 1.25,
    by_family: { chat: 1, deep: 3, code: 1 }, by_rung: { "1": 1, "2": 1, "3": 3 },
    openers: 1, provisional_rebinds: 1, upgrades: 1, shadow_down: 1, new_task_high: 2, prompt_versions: [JEV_PROMPT_VERSION, "oldver01"].sort(),
    by_family_rung: [{ family: "chat", rung: 1, n: 1 }, { family: "code", rung: 2, n: 1 }, { family: "deep", rung: 3, n: 3 }],
    by_acted: { provisional: 1, rebind: 1, none: 1, shadow_down: 1, upgrade: 1 },
  });
  // F at 0.1/0.4: 0.2 + 0.4 = $0.60 actual; judgments of the chat from its first decision on: 5 × $0.25 = $1.25 overhead
  const s = routeSavings(db, W, "B");
  expect([s.actual_usd, s.overhead_usd].map((x) => Math.round(x * 1e6) / 1e6)).toEqual([0.6, 1.25]);
});
