import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { MEASURE_DEFAULTS, metric, share, type Measure, type MetricValue, type Range } from "./dashboard/metrics.ts";
import { TURN_START_JOIN, windowOf } from "./dashboard/queries.ts";
import { todayIn } from "./time.ts";

/** M10.6 §5: what a baseline holds: the §4 metrics and the existing ones a settings change moves. */
export const BASELINE_METRICS: string[] = [
  "cost_per_turn_usd_p50", "cost_per_turn_usd_p95", "cost_per_conversation_usd_p50", "cost_per_conversation_usd_p95",
  "agent_input_tokens_p50", "agent_input_tokens_p95", "base_overhead_tokens_p50", "requests_per_turn_p50", "requests_per_turn_p95", "model_spend_share",
  "tool_def_share", "tools_offered_mean", "tool_calls_by_name", "tool_result_chars_p95", "tool_error_rate", "oversized_tool_results", "tool_unused_share", "searches_per_turn_p95",
  "agent_spend_usd", "side_spend_usd", "overhead_spend_usd", "cache_read_share", "cache_breaks", "error_rate", "upstream_ttfb_ms_p50", "upstream_ttfb_ms_p95",
];

export type Baseline = {
  label: string;
  created_at: string;
  range: { from: string; to: string };
  tz: string;
  engine: { version: string; git_sha: string | null; config_hash: string }[];
  counts: { requests: number; conversations: number; turns: number };
  metrics: Record<string, MetricValue>;
  benchmark?: { eval_run_id: string; cases: number; cost_usd: number | null };
};

const LABEL = /^[a-z0-9-]{1,40}$/;
function checkLabel(label: string): void {
  if (!LABEL.test(label)) throw new Error(`label: ${JSON.stringify(label)} must be 1–40 of a-z, 0-9 and -`);
}

/**
 * A snapshot of the range: numbers, model, tool and purpose names only (the metrics' values and splits), never prompt text or conversation ids.
 * `opts` carries `config.dashboard.thresholds` and `config.measure`, as the dashboard reads them.
 */
export function buildBaseline(db: DatabaseSync, range: Range, label: string, opts: { thresholds?: Record<string, number>; measure?: Measure; now?: Date; benchmark?: string } = {}): Baseline {
  checkLabel(label);
  let benchmark: Baseline["benchmark"];
  if (opts.benchmark !== undefined) {
    // M10.6 §6.3: the controlled numbers of a benchmark run ride in the snapshot: its cases and their summed cost (null when any arm's cost is unknown)
    const run = db.prepare("select cases from eval_runs where id = ?").get(opts.benchmark) as { cases: number } | undefined;
    if (!run) throw new Error(`--benchmark: eval run ${opts.benchmark} not found`);
    let cost: number | null = 0;
    for (const r of db.prepare("select detail_json from eval_results where eval_run_id = ?").all(opts.benchmark) as { detail_json: string }[])
      for (const x of (JSON.parse(r.detail_json).runs ?? []) as { cost: number | null }[]) cost = cost === null || x.cost === null ? null : cost + x.cost;
    benchmark = { eval_run_id: opts.benchmark, cases: run.cases, cost_usd: cost };
  }
  const w = windowOf(range.from, range.to, range.tz);
  const engine = db
    .prepare(`select distinct e.version, e.git_sha, e.config_hash from requests r join request_meta m on m.request_id = r.id join engine_runs e on e.id = m.run_id
      where r.at >= ? and r.at < ? order by e.started_at, e.id`)
    .all(w.fromIso, w.toIso) as Baseline["engine"];
  const counts = db.prepare("select count(*) as requests, count(distinct conversation_id) as conversations from requests r where r.at >= ? and r.at < ?").get(w.fromIso, w.toIso) as {
    requests: number; conversations: number;
  };
  const { turns } = db.prepare(`select count(*) as turns from requests r ${TURN_START_JOIN} where r.at >= ? and r.at < ?`).get(w.fromIso, w.toIso) as { turns: number };
  const read = share(db);
  return {
    label,
    created_at: (opts.now ?? new Date()).toISOString(),
    range: { from: range.from, to: range.to },
    tz: range.tz,
    engine: engine.map((e) => ({ version: e.version, git_sha: e.git_sha, config_hash: e.config_hash })),
    counts: { requests: counts.requests, conversations: counts.conversations, turns },
    metrics: Object.fromEntries(BASELINE_METRICS.map((n) => [n, metric(db, n, range, undefined, opts.thresholds, read, opts.measure ?? MEASURE_DEFAULTS)])),
    ...(benchmark ? { benchmark } : {}),
  };
}

/** Writes `<dir>/<YYYY-MM-DD>-<label>.json` (the day it was taken, in its tz) and returns the path; an existing file is never overwritten. */
export function writeBaseline(dir: string, b: Baseline): string {
  checkLabel(b.label);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${todayIn(b.tz, new Date(b.created_at))}-${b.label}.json`);
  try {
    writeFileSync(path, JSON.stringify(b, null, 2) + "\n", { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${path} exists: choose another label`);
    throw e;
  }
  return path;
}

/**
 * Which way is better, per baseline metric (§5): lower for cost, tokens, depth, errors, oversize and unused tools; higher for cache reads.
 * `model_spend_share` (the largest model's share) is neutral: a router that moves most spend to one cheap model raises it while cost falls,
 * so its move is "changed", never better or worse; the cost metrics score the router.
 */
export const DIRECTION: Record<string, "lower" | "higher" | "neutral"> = {
  cost_per_turn_usd_p50: "lower", cost_per_turn_usd_p95: "lower", cost_per_conversation_usd_p50: "lower", cost_per_conversation_usd_p95: "lower",
  agent_input_tokens_p50: "lower", agent_input_tokens_p95: "lower", base_overhead_tokens_p50: "lower", requests_per_turn_p50: "lower", requests_per_turn_p95: "lower",
  model_spend_share: "neutral", tool_def_share: "lower", tools_offered_mean: "lower", tool_calls_by_name: "lower", tool_result_chars_p95: "lower", tool_error_rate: "lower",
  oversized_tool_results: "lower", tool_unused_share: "lower", searches_per_turn_p95: "lower",
  agent_spend_usd: "lower", side_spend_usd: "lower", overhead_spend_usd: "lower", cache_read_share: "higher", cache_breaks: "lower", error_rate: "lower",
  upstream_ttfb_ms_p50: "lower", upstream_ttfb_ms_p95: "lower",
};

export type DiffRow = { metric: string; a: number | null; b: number | null; change: number | null; verdict: "better" | "worse" | "same" | "changed" | "n/a" };

/** One row per metric of either file, in BASELINE_METRICS order then any other: change = b − a; same when both are 0 or |change| < 1% of |a|; a neutral metric that moved is changed. */
export function diffBaselines(a: Baseline, b: Baseline): DiffRow[] {
  const names = [...new Set([...BASELINE_METRICS, ...Object.keys(a.metrics), ...Object.keys(b.metrics)])].filter((n) => n in a.metrics || n in b.metrics);
  return names.map((metric) => {
    const x = a.metrics[metric]?.value ?? null;
    const y = b.metrics[metric]?.value ?? null;
    if (x === null || y === null) return { metric, a: x, b: y, change: null, verdict: "n/a" };
    const change = y - x;
    const dir = DIRECTION[metric];
    const same = (x === 0 && y === 0) || Math.abs(change) < 0.01 * Math.abs(x);
    const verdict = same ? "same" : !dir ? "n/a" : dir === "neutral" ? "changed" : (change < 0) === (dir === "lower") ? "better" : "worse";
    return { metric, a: x, b: y, change, verdict };
  });
}

const cell = (n: number | null) => (n === null ? "n/a" : String(Number(n.toPrecision(6))));
/** The diff as a plain table, one line per metric. */
export function renderDiff(rows: DiffRow[]): string {
  const lines = [["metric", "a", "b", "change", "verdict"], ...rows.map((r) => [r.metric, cell(r.a), cell(r.b), r.change === null ? "n/a" : (r.change > 0 ? "+" : "") + cell(r.change), r.verdict])];
  const widths = lines[0]!.map((_, i) => Math.max(...lines.map((l) => l[i]!.length)));
  return lines.map((l) => l.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n") + "\n";
}

/** A baseline file name as writeBaseline makes it; the dashboard reads nothing else from the folder, and never a path. */
export const BASELINE_NAME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}-[a-z0-9-]{1,40}\.json$/;

/** The folder's baselines, newest name first; a missing folder is none, an unreadable file is left out. */
export function listBaselines(dir: string): { name: string; label: string; created_at: string; range: Baseline["range"] }[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => BASELINE_NAME.test(n));
  } catch {
    return [];
  }
  return names.sort().reverse().flatMap((name) => {
    const b = readBaseline(dir, name);
    return b ? [{ name, label: b.label, created_at: b.created_at, range: b.range }] : [];
  });
}

/** One baseline by file name (BASELINE_NAME, checked by the caller and again here); null when missing or not JSON. */
export function readBaseline(dir: string, name: string): Baseline | null {
  if (!BASELINE_NAME.test(name)) return null;
  try {
    return JSON.parse(readFileSync(join(dir, name), "utf8")) as Baseline;
  } catch {
    return null;
  }
}
