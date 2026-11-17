import { mkdirSync, writeFileSync } from "node:fs";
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
export function buildBaseline(db: DatabaseSync, range: Range, label: string, opts: { thresholds?: Record<string, number>; measure?: Measure; now?: Date } = {}): Baseline {
  checkLabel(label);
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
