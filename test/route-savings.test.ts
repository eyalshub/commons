import { expect, test } from "vitest";
import { openDb } from "../src/db.ts";
import { routeSavings } from "../src/dashboard/routing.ts";
import { recordDecision } from "../src/router.ts";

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
