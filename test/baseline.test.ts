import { test, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Baseline, BASELINE_METRICS, buildBaseline, DIRECTION, diffBaselines, writeBaseline } from "../src/baseline.ts";
import { openDb } from "../src/db.ts";
import type { Range } from "../src/dashboard/metrics.ts";
import { todayIn } from "../src/time.ts";
import { seed } from "./helpers/seed.ts";

const SMALL = { requests: 600, bigBodies: 3, conversations: 40, memories: 60, audits: 120, contextItems: 300, events: 200 };
const seeded = () => {
  const db = openDb(":memory:");
  seed(db, SMALL);
  return db;
};
const today = todayIn("UTC");
const R: Range = { from: `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`, to: today, tz: "UTC" }; // the seed's 30 days and more

test("buildBaseline --benchmark copies the run's cases and sums its cost; one unknown cost makes it null; an unknown run is an error; without it there is no benchmark key", () => {
  const db = seeded();
  const run = (db.prepare("select id from engine_runs limit 1").get() as { id: string }).id;
  const ann = db.prepare("insert into annotations(id, target_kind, target_id, label, created_at) values (?, 'request', 'rq', 'benchmark', ?)");
  db.prepare("insert into eval_runs(id, at, run_id, source, cases, passed) values ('ev_b', ?, ?, 'cli', 2, 0)").run(new Date().toISOString(), run);
  const res = db.prepare("insert into eval_results(eval_run_id, annotation_id, passed, detail_json) values ('ev_b', ?, null, ?)");
  ann.run("a1", new Date().toISOString());
  ann.run("a2", new Date().toISOString());
  res.run("a1", JSON.stringify({ runs: [{ model: "m", cost: 0.01 }, { model: "n", cost: 0.02 }] }));
  res.run("a2", JSON.stringify({ runs: [{ model: "m", cost: 0.03 }] }));
  expect(buildBaseline(db, R, "b", { benchmark: "ev_b" }).benchmark).toEqual({ eval_run_id: "ev_b", cases: 2, cost_usd: expect.closeTo(0.06, 6) });
  db.prepare("update eval_results set detail_json = ? where annotation_id = 'a2'").run(JSON.stringify({ runs: [{ model: "m", cost: null }] }));
  expect(buildBaseline(db, R, "b", { benchmark: "ev_b" }).benchmark).toMatchObject({ cost_usd: null });
  expect(() => buildBaseline(db, R, "b", { benchmark: "ev_none" })).toThrow(/not found/);
  expect(buildBaseline(db, R, "b")).not.toHaveProperty("benchmark");
});

test("buildBaseline has every BASELINE_METRICS key and the engine runs in range", () => {
  const db = seeded();
  const b = buildBaseline(db, R, "seeded");
  expect(Object.keys(b.metrics)).toEqual(BASELINE_METRICS);
  for (const n of BASELINE_METRICS) expect(b.metrics[n]!.value === null ? typeof b.metrics[n]!.reason : "number", n).toMatch(/string|number/);
  const runs = db.prepare("select version, git_sha, config_hash from engine_runs where id in (select distinct run_id from request_meta) order by started_at").all();
  expect(b.engine).toEqual(runs.map((r) => ({ ...r })));
  expect(b.counts.requests).toBe((db.prepare("select count(*) as n from requests").get() as { n: number }).n);
  expect(b).toMatchObject({ label: "seeded", range: { from: R.from, to: R.to }, tz: "UTC" });
});

test("no prompt text: a seeded database's turn texts appear nowhere in the JSON", () => {
  const db = seeded();
  const json = JSON.stringify(buildBaseline(db, R, "seeded"));
  const texts = (db.prepare("select distinct prompt_text from turns where prompt_text is not null and length(prompt_text) > 3").all() as { prompt_text: string }[]).map((r) => r.prompt_text);
  expect(texts.length).toBeGreaterThan(0);
  for (const t of texts) expect(json).not.toContain(t);
  const ids = (db.prepare("select id from conversations").all() as { id: string }[]).map((r) => r.id);
  for (const id of ids) expect(json).not.toContain(id);
});

test("label with a slash is refused", () => {
  const db = openDb(":memory:");
  expect(() => buildBaseline(db, R, "../x")).toThrow(/label/);
  const b = buildBaseline(db, R, "ok");
  expect(() => writeBaseline(mkdtempSync(join(tmpdir(), "commons-bl-")), { ...b, label: "a/b" })).toThrow(/label/);
});

test("an existing file is not overwritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "commons-bl-"));
  const b = buildBaseline(openDb(":memory:"), R, "same", { now: new Date("2026-11-17T10:00:00Z") });
  const path = writeBaseline(dir, b);
  expect(path).toBe(join(dir, "2026-11-17-same.json"));
  const first = readFileSync(path, "utf8");
  expect(() => writeBaseline(dir, { ...b, counts: { ...b.counts, requests: 99 } })).toThrow(/exists/);
  expect(readFileSync(path, "utf8")).toBe(first);
  expect(existsSync(path)).toBe(true);
});

const withValues = (values: Record<string, number | null>): Baseline => ({
  label: "x", created_at: "2026-11-17T00:00:00Z", range: { from: "2026-11-10", to: "2026-11-16" }, tz: "UTC", engine: [], counts: { requests: 0, conversations: 0, turns: 0 },
  metrics: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v === null ? { value: null, reason: "none" } : { value: v }])),
});
const row = (a: Record<string, number | null>, b: Record<string, number | null>, name: string) => diffBaselines(withValues(a), withValues(b)).find((r) => r.metric === name)!;

test("diff: lower is better for cost, higher for cache_read_share", () => {
  expect(row({ cost_per_turn_usd_p50: 0.02 }, { cost_per_turn_usd_p50: 0.01 }, "cost_per_turn_usd_p50")).toEqual({ metric: "cost_per_turn_usd_p50", a: 0.02, b: 0.01, change: -0.01, verdict: "better" });
  expect(row({ cost_per_turn_usd_p50: 0.01 }, { cost_per_turn_usd_p50: 0.02 }, "cost_per_turn_usd_p50").verdict).toBe("worse");
  expect(row({ cache_read_share: 0.5 }, { cache_read_share: 0.7 }, "cache_read_share").verdict).toBe("better");
  expect(row({ cache_read_share: 0.7 }, { cache_read_share: 0.5 }, "cache_read_share").verdict).toBe("worse");
  // same: both 0, or a change under 1% of a
  expect(row({ oversized_tool_results: 0 }, { oversized_tool_results: 0 }, "oversized_tool_results").verdict).toBe("same");
  expect(row({ agent_input_tokens_p50: 5000 }, { agent_input_tokens_p50: 5040 }, "agent_input_tokens_p50").verdict).toBe("same");
  expect(row({ agent_input_tokens_p50: 5000 }, { agent_input_tokens_p50: 5060 }, "agent_input_tokens_p50").verdict).toBe("worse");
});

test("diff: model_spend_share is neutral, a move is changed, never better or worse", () => {
  expect(DIRECTION.model_spend_share).toBe("neutral");
  expect(row({ model_spend_share: 0.5 }, { model_spend_share: 0.9 }, "model_spend_share").verdict).toBe("changed");
  expect(row({ model_spend_share: 0.9 }, { model_spend_share: 0.5 }, "model_spend_share").verdict).toBe("changed");
  expect(row({ model_spend_share: 0.5 }, { model_spend_share: 0.502 }, "model_spend_share").verdict).toBe("same");
});

test("diff: n/a on either side is n/a", () => {
  expect(row({ tool_def_share: null }, { tool_def_share: 0.4 }, "tool_def_share")).toEqual({ metric: "tool_def_share", a: null, b: 0.4, change: null, verdict: "n/a" });
  expect(row({ tool_def_share: 0.4 }, { tool_def_share: null }, "tool_def_share").verdict).toBe("n/a");
  expect(row({ tool_def_share: 0.4 }, {}, "tool_def_share").verdict).toBe("n/a"); // missing from one file
});

test("every BASELINE_METRICS name has a direction", () => {
  for (const n of BASELINE_METRICS) expect(DIRECTION[n], n).toMatch(/^(lower|higher|neutral)$/);
  expect(Object.keys(DIRECTION).sort()).toEqual([...BASELINE_METRICS].sort());
});
