import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MeasureConfig } from "../config.ts";
import { UNASSIGNED } from "../memory/store.ts";
import { addDays } from "./spend.ts";
import { countersOf, sensorCounts, type SensorCounts } from "./sensors.ts";
import { todayIn } from "../time.ts";
import { byHour, costLookup, isCacheBreak, percentile, PROFILE_SQL, promptSize, REQUESTS_PER_HOUR, ROW_JOINS, TURN_START_JOIN, turnStarts, windowOf, windowRows, type CostedRow, type Window } from "./queries.ts";

export type Range = { from: string; to: string; tz: string }; // local dates (YYYY-MM-DD, inclusive) in tz
export type Group = "version" | "config" | "profile" | "model" | "project"; // config: the engine run's config_hash (M10.6)
export type MetricValue = { value: number | null; reason?: string /* when null: "n/a" with why */; groups?: Record<string, number | null>; warn?: boolean };

type Row = Record<string, any>;
/** What a metric computes from its rows; `check` is the number its warning compares with the threshold (warn when check > threshold). */
type Out = { value: number | null; reason?: string; groups?: Record<string, number | null>; check?: number | null };
/** `warnDays`: §8 fixes the warning's window (7 or 30 days ending with the range); the value still follows the range asked for. */
type Def = { rows(db: DatabaseSync, w: Window, read: Read): Row[]; reduce(rows: Row[], ctx: { db: DatabaseSync; w: Window; read: Read; measure: Measure }): Out; warnDays?: number };
/** The `measure` settings metrics read (M10.6 §3.3), passed like thresholds: `config.measure` from the API, the config defaults otherwise. */
export type Measure = Pick<MeasureConfig, "tool_result_warn_chars" | "search_tools">;
export const MEASURE_DEFAULTS: Measure = { tool_result_warn_chars: 30000, search_tools: ["search_web", "web_search_local"] };
/** A row source read through `read`: once per (source, window) for every metric of one call. */
type Source<W, T> = (db: DatabaseSync, w: W, read: Read) => T;
export type Read = <W extends { fromIso: string; toIso: string }, T>(f: Source<W, T>, w: W) => T;

/**
 * Stage 3c: one read per (source, window) for a whole dashboard call: every metric of a `metrics` or `inbox` call, their group keys and their
 * warning windows share the rows (sources never change the rows they return; the metrics only filter them).
 */
export function share(db: DatabaseSync): Read {
  const seen = new Map<unknown, Map<string, unknown>>();
  const read: Read = (f, w) => {
    const byWindow = seen.get(f) ?? seen.set(f, new Map()).get(f)!;
    const k = `${w.fromIso}|${w.toIso}`;
    if (!byWindow.has(k)) byWindow.set(k, f(db, w, read));
    return byWindow.get(k) as ReturnType<typeof f>;
  };
  return read;
}

const DAY = 86_400_000;
const na = (reason: string): Out => ({ value: null, reason });
const ratio = (n: number, d: number) => (d ? n / d : null);
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : null);
const round = (n: number) => Math.round(n * 1e9) / 1e9;
const count = <T>(xs: T[], f: (x: T) => boolean) => xs.filter(f).length;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const shares = (rows: Row[], key: (r: Row) => string, keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, ratio(count(rows, (r) => key(r) === k), rows.length)]));

/** The §8 Warn column: warn when the metric's check value is over it. `config.dashboard.thresholds` overrides by name. */
export const DEFAULT_THRESHOLDS: Record<string, number> = {
  overhead_spend_usd: 0.15, // overhead / agent spend
  unknown_cost_rows: 0,
  cache_read_share: 10, // points lost by any model against the previous window of the same length
  cache_breaks: 0, // per day on agent rows
  upstream_ttfb_ms_p95: 1.5, // × the 30-day median
  commons_added_ms_p95: 300,
  embed_timeout_rate: 0.1,
  error_rate: 0.005, // owner commons
  context_status_split: 0.1, // timeout + error
  judge_silent_rate: 0.1,
  reflection_failure_rate: 0.05, // parse
  memory_baseline_win_rate: 0, // (worse − better) / judged
  memory_correction_rate: 0.2,
  unassigned_queue: 20,
  stale_open_turns: 0,
  unjoined_tool_call_share: 0.01,
  translation_fault_rate: 0.005,
  conversation_splits: 0,
  dashboard_api_ms_p95: 150,
  promote_failures: 0, // §5 Maintenance
  requests_per_turn_p95: 10, // M10.6 §4: agent rows per turn
  tool_error_rate: 0.1,
  oversized_tool_results: 0, // results over measure.tool_result_warn_chars
  searches_per_turn_p95: 4,
};

// ---- row sources -----------------------------------------------------------------------------------------

const requestRows = (db: DatabaseSync, w: Window): Row[] => windowRows(db, w); // their `model` is served_model
const agentRows = (rows: Row[]) => rows.filter((r) => r.origin === "client" && r.purpose == null && r.endpoint !== "count_tokens");

/** Σ known cost of the rows; null with no row to price. */
function spend(rows: Row[], reason: string): Out {
  if (!rows.length) return na(reason);
  const cost = costLookup(rows as CostedRow[]);
  return { value: round(sum(rows.filter((r) => r.endpoint !== "count_tokens").map((r) => cost(r as CostedRow)!.cost ?? 0))) };
}

const decisionRows = (db: DatabaseSync, w: Window) =>
  db.prepare(`select d.outcome, d.judge, d.judge_ms, e.version, e.config_hash as config, mm.project, coalesce(cm.profile, case when rr.id is null then null else 'agent' end) as profile, null as model
      from save_decisions d left join engine_runs e on e.id = d.run_id left join memories mm on mm.id = d.memory_id
      left join reflection_runs rr on rr.id = d.reflection_run_id left join conversation_meta cm on cm.conversation_id = rr.conversation_id
      where d.at >= ? and d.at < ?`).all(w.fromIso, w.toIso) as Row[];
const judged = (rows: Row[]) => rows.filter((r) => r.judge !== null && r.judge !== "not_asked");

const runRows = (db: DatabaseSync, w: Window) =>
  db.prepare(`select rr.failure, rr.failed, rr.saved, rr.model, c.project, coalesce(cm.profile, 'agent') as profile,
        (select e.version from request_meta m join engine_runs e on e.id = m.run_id where m.reflection_run_id = rr.id limit 1) as version,
        (select e.config_hash from request_meta m join engine_runs e on e.id = m.run_id where m.reflection_run_id = rr.id limit 1) as config
      from reflection_runs rr left join conversations c on c.id = rr.conversation_id left join conversation_meta cm on cm.conversation_id = rr.conversation_id
      where rr.at >= ? and rr.at < ?`).all(w.fromIso, w.toIso) as Row[];

/** Turns that started in the window, with their status, start time and grouping keys. */
const turnRows = (db: DatabaseSync, w: Window) =>
  db.prepare(`select t.status, r.at, r.served_model as model, e.version, e.config_hash as config, ${PROFILE_SQL} as profile, c.project
      from requests r ${TURN_START_JOIN} ${ROW_JOINS} where r.at >= ? and r.at < ?`).all(w.fromIso, w.toIso) as Row[];

/** Memory Stage 1 §5: the sensor counts of the window, one row, read once per window for all five metrics (sensors.ts). */
const sensorRows = (db: DatabaseSync, w: Window): Row[] => [sensorCounts(db, w.fromIso, w.toIso)];
/** A count, n/a only when the range holds neither a client chat request nor anything counted. */
const sensorCount = (key: "turns_detected" | "reflections_run" | "candidates_extracted" | "candidates_admitted"): Def => ({
  rows: (_, w, read) => read(sensorRows, w),
  reduce: (rows) => {
    const c = rows[0] as SensorCounts | undefined;
    if (!c) return na("no sensor counts"); // a grouped key: the counts have no group
    return c.chat_requests || c[key] ? { value: countersOf(c)[key] } : na("no client chat requests in range");
  },
});

// ---- M10.6 §4 sources: whole turns and whole conversations, read by conversation (requests_conversation covers every column priced) ----

/** r2's columns as costLookup prices them (PRICED_COLUMNS of the joined row), with its turn and ok. */
const UNIT_COLUMNS = `r2.id, r2.conversation_id, r2.seq, r2.at, r2.endpoint, r2.origin, r2.purpose, r2.served_model, r2.usage_input, r2.usage_output,
  r2.cache_read, r2.cache_write, r2.cost_usd, r2.turn_id, m2.provider_kind, e2.price_json, m2.ok`;
const UNIT_JOINS = "left join request_meta m2 on m2.request_id = r2.id left join engine_runs e2 on e2.id = m2.run_id";

/**
 * Every request from a turn's start (in the window) up to the next turn's start in its conversation, as `unit` = the turn id; grouping keys are the
 * start request's, so a group holds whole turns. A turn's rows are its agent rows (`turn_id`) and the side rows in that span (side calls get no turn id).
 */
const turnUnits = (db: DatabaseSync, w: Window) =>
  db.prepare(`select t.id as unit, ${UNIT_COLUMNS}, r.served_model as model, e.version, e.config_hash as config, ${PROFILE_SQL} as profile, c.project
      from requests r ${TURN_START_JOIN} ${ROW_JOINS}
      join requests r2 indexed by requests_conversation on r2.conversation_id = r.conversation_id and r2.seq >= r.seq
        and r2.seq < coalesce((select min(t2.started_seq) from turns t2 where t2.conversation_id = t.conversation_id and t2.started_seq > t.started_seq), 9e18)
      ${UNIT_JOINS} where r.at >= ? and r.at < ?`).all(w.fromIso, w.toIso) as Row[];

/** Own and side conversations are not a question someone asked. */
const SYNTHETIC = ["cv_side", "cv_commons", "cv_dashboard"];
/** Every request of each conversation started in the window, as `unit` = the conversation id; grouping keys per row. */
const conversationUnits = (db: DatabaseSync, w: Window) =>
  db.prepare(`select c0.id as unit, ${UNIT_COLUMNS}, r2.served_model as model, e2.version, e2.config_hash as config, coalesce(m2.profile, cm.profile, 'agent') as profile, c0.project
      from conversations c0 indexed by conversations_first_at join requests r2 indexed by requests_conversation on r2.conversation_id = c0.id ${UNIT_JOINS}
      left join conversation_meta cm on cm.conversation_id = c0.id
      where c0.first_at >= ? and c0.first_at < ? and c0.id not in (select value from json_each(?))`).all(w.fromIso, w.toIso, JSON.stringify(SYNTHETIC)) as Row[];

const turnRowsOf = (rows: Row[]) => rows.filter((r) => (r.origin === "client" && r.purpose === "side") || (agentRows([r]).length && r.turn_id === r.unit));
const byUnit = (rows: Row[]) => {
  const out = new Map<string, Row[]>();
  for (const r of rows) (out.get(r.unit) ?? out.set(r.unit, []).get(r.unit)!).push(r);
  return out;
};
/**
 * Σ known cost per unit; a unit with a row of unknown cost (no price, NULL usage) is left out and counted, never priced as 0 (Review Focus 5).
 * An error row's usage is dropped by design: it counts 0, as `unknown_cost_rows` lists it apart.
 */
function unitCosts(rows: Row[]): { costs: number[]; unknown: number } {
  const cost = costLookup(rows as CostedRow[]);
  const costs: number[] = [];
  let unknown = 0;
  for (const unit of byUnit(rows).values()) {
    const priced = unit.filter((r) => r.endpoint !== "count_tokens").map((r) => cost(r as CostedRow)!);
    if (priced.some((c) => c.reason === "no_price" || c.reason === "null_usage")) unknown++;
    else costs.push(round(sum(priced.map((c) => c.cost ?? 0))));
  }
  return { costs, unknown };
}
const unitCostP = (rows: Row[], q: number, what: string): Out => {
  if (!rows.length) return na(`no ${what}s started in range`);
  const { costs, unknown } = unitCosts(rows);
  const reason = unknown ? `${unknown} ${what}${unknown === 1 ? "" : "s"} left out: a row with unknown cost` : undefined;
  if (!costs.length) return na(reason!);
  return { value: percentile(costs, q), ...(reason ? { reason } : {}) };
};
const agentPerTurn = (rows: Row[]) => [...byUnit(agentRows(rows).filter((r) => r.turn_id === r.unit)).values()].map((u) => u.length);
/** Input tokens of the first agent row (by seq) of each conversation, when it has usage. */
const firstAgentInput = (rows: Row[]) =>
  [...byUnit(agentRows(rows)).values()].map((u) => u.reduce((a, b) => (b.seq < a.seq ? b : a))).filter((r) => r.usage_input !== null).map((r) => promptSize(r as never));

/** Tool calls made by requests in the window (by the calling request's time), with the result's size and error flag (M10.6 §3.2). */
const toolRows = (db: DatabaseSync, w: Window) =>
  db.prepare(`select tc.name, tc.result_request_id, tc.result_chars, tc.result_error, r.id as request_id, r.conversation_id, r.served_model as model, e.version, e.config_hash as config, ${PROFILE_SQL} as profile, c.project
      from tool_calls tc join requests r on r.id = tc.request_id ${ROW_JOINS} where r.at >= ? and r.at < ?`).all(w.fromIso, w.toIso) as Row[];
/** The calls of each turn's agent rows, as `unit` = the turn id, beside the turns themselves (a turn without a call counts 0). */
const turnToolRows = (db: DatabaseSync, w: Window, read: Read) => [
  ...read(turnUnits, w).map((r) => ({ ...r, src: "turn" })),
  ...(db.prepare(`select t.id as unit, tc.name, r.served_model as model, e.version, e.config_hash as config, ${PROFILE_SQL} as profile, c.project
      from requests r ${TURN_START_JOIN} ${ROW_JOINS}
      join requests r2 indexed by requests_conversation on r2.conversation_id = r.conversation_id and r2.seq >= r.seq and r2.turn_id = t.id
        and r2.origin = 'client' and r2.purpose is null and r2.endpoint != 'count_tokens'
      join tool_calls tc on tc.request_id = r2.id where r.at >= ? and r.at < ?`).all(w.fromIso, w.toIso) as Row[]).map((r) => ({ ...r, src: "call" })),
];
/**
 * Tool names offered in the window: every `tools_names` written in it, and per conversation the names in effect at its first row in the window
 * (written before the window and unchanged since: NULL rows mean "same as before", §3.1). Beside them, the names called in the window.
 */
const offeredRows = (db: DatabaseSync, w: Window, read: Read) => [
  ...(db.prepare(`select m.tools_names as names from requests r join request_meta m on m.request_id = r.id where r.at >= ? and r.at < ? and m.tools_names is not null
      union select (select m3.tools_names from requests r3 indexed by requests_conversation join request_meta m3 on m3.request_id = r3.id
          where r3.conversation_id = x.conversation_id and r3.seq < x.seq and m3.tools_names is not null order by r3.seq desc limit 1)
        from (select r.conversation_id, min(r.seq) as seq from requests r where r.at >= ? and r.at < ? group by r.conversation_id) x`)
    .all(w.fromIso, w.toIso, w.fromIso, w.toIso) as Row[])
    .flatMap((r) => (r.names ? String(r.names).split(",") : []))
    .map((name) => ({ src: "offered", name, version: null, config: null, model: null, profile: null, project: null })),
  ...read(toolRows, w).map((r) => ({ ...r, src: "called" })),
];
const BEFORE = "recorded before M10.6";
/** Tool calls with a result: n/a "recorded before M10.6" when none of them has the column filled. */
const withResult = (rows: Row[], col: string): Row[] | Out => {
  const answered = rows.filter((r) => r.result_request_id !== null);
  if (!answered.length) return na("no tool results in range");
  const mine = answered.filter((r) => r[col] !== null);
  return mine.length ? mine : na(col === "result_error" ? `no tool result with an error flag in range (${BEFORE})` : `no tool result with a size in range (${BEFORE})`);
};
const perName = (rows: Row[], f: (rs: Row[]) => number | null) => {
  const names = [...new Set(rows.map((r) => String(r.name)))].sort();
  return Object.fromEntries(names.map((n) => [n, f(rows.filter((r) => r.name === n))]));
};
const p95Chars = (rs: Row[]) => percentile(rs.map((r) => r.result_chars), 0.95);
const errorRate = (rs: Row[]) => ratio(count(rs, (r) => r.result_error === 1), rs.length);

/** §8 error_rate: request-path codes logged by the server and context with owner commons (worker and CLI errors are not the request path). */
export const REQUEST_PATH_CODES = ["context.failed", "route.binding_failed", "record.write_failed", "record.turn_failed", "record.context_items_failed", "record.price_failed", "server.internal"];

/**
 * §6.2 conversation_splits, from meta and turns only (no body): pairs (A, B) of one profile, B started within 24 h after A's last request, where
 * B's first person text equals the masked prompt of a non-first turn of A (trimmed history), or B opens with A's first text but starts mid-history
 * (its first turn's prompt is not its first person text: the history rode on under a new key, as a date-variable system prompt makes it).
 */
export function splitPairs(db: DatabaseSync, w: { fromIso: string; toIso: string }): { b: string; a: string; kind: "trimmed" | "key_change"; profile: string; project: string | null }[] {
  // both conversation reads are bounded by time (conversations_first_at, conversations_last_at), and each is one read, not one per B
  const bs = db.prepare(`select c.id, c.first_at, c.project, cm.profile, cm.first_text_hash from conversations c indexed by conversations_first_at
      join conversation_meta cm on cm.conversation_id = c.id where cm.profile is not null and cm.first_text_hash is not null and c.first_at >= ? and c.first_at < ?`).all(w.fromIso, w.toIso) as Row[];
  // the A candidates of every B in one read (last_at from a day before the window to its end), by profile in index order (last_at, rowid)
  const byProfile = new Map<string, Row[]>();
  for (const a of db.prepare(`select c.id, c.last_at, cm.profile, cm.first_text_hash from conversations c indexed by conversations_last_at join conversation_meta cm on cm.conversation_id = c.id
      where c.last_at >= ? and c.last_at <= ? order by c.last_at, c.rowid`).all(new Date(Date.parse(w.fromIso) - DAY).toISOString(), w.toIso) as Row[])
    (byProfile.get(a.profile) ?? byProfile.set(a.profile, []).get(a.profile)!).push(a);
  /** A of B's profile, not B, whose last request is within the 24 h before B started (as `last_at <= ? and last_at >= ?` selects). */
  const before = (b: Row) => {
    const list = byProfile.get(b.profile) ?? [];
    const from = new Date(Date.parse(b.first_at) - DAY).toISOString();
    let lo = 0;
    for (let hi = list.length; lo < hi; ) {
      const mid = (lo + hi) >> 1;
      if (list[mid]!.last_at < from) lo = mid + 1;
      else hi = mid;
    }
    const out: Row[] = [];
    for (let i = lo; i < list.length && list[i]!.last_at <= b.first_at; i++) if (list[i]!.id !== b.id) out.push(list[i]!);
    return out;
  };
  const prompts = db.prepare("select idx, prompt_text from turns where conversation_id = ? and prompt_text is not null order by idx");
  // each conversation's prompt hashes once per call: one A is a candidate for every B of its profile in the 24 h after it
  const hashed = new Map<string, { idx: number; hash: string }[]>();
  const hashes = (id: string) => hashed.get(id) ?? hashed.set(id, (prompts.all(id) as Row[]).map((t) => ({ idx: t.idx, hash: sha(t.prompt_text) }))).get(id)!;
  const out: ReturnType<typeof splitPairs> = [];
  for (const b of bs) {
    const first = hashes(b.id)[0];
    const midHistory = !!first && first.hash !== b.first_text_hash;
    for (const a of before(b)) {
      const trimmed = hashes(a.id).some((t) => t.idx > 1 && t.hash === b.first_text_hash);
      if (trimmed || (midHistory && a.first_text_hash === b.first_text_hash)) out.push({ b: b.id, a: a.id, kind: trimmed ? "trimmed" : "key_change", profile: b.profile, project: b.project });
    }
  }
  return out;
}

// ---- the §8 definitions ----------------------------------------------------------------------------------

const ttfbRows = (rows: Row[]) => rows.filter((r) => r.origin === "client" && r.ok === 1 && r.stream === 1 && r.first_byte_ms !== null);
const p = (rows: Row[], f: (r: Row) => number | null, q: number, reason: string): Out => {
  const values = rows.map(f).filter((v): v is number => v !== null);
  return values.length ? { value: percentile(values, q) } : na(reason);
};

/** §8 cache_read_share for rows of one provider kind; null when they mix kinds (never averaged). */
function cacheShare(rows: Row[]): number | null {
  const kinds = new Set(rows.map((r) => r.provider_kind));
  if (kinds.size !== 1) return null;
  const read = sum(rows.map((r) => r.cache_read ?? 0));
  const prompt = kinds.has("openai") ? sum(rows.map((r) => r.usage_input)) : sum(rows.map((r) => r.usage_input + (r.cache_read ?? 0) + (r.cache_write ?? 0)));
  return ratio(read, prompt);
}
/** cache_read_share's previous window, per model; and upstream_ttfb's 30-day median: sources, so one call computes each once. */
const prevShares = (_: DatabaseSync, w: Window, read: Read) => perModel(cacheRows(read(requestRows, w)));
const ttfbMedian = (_: DatabaseSync, w: Window, read: Read) => percentile(ttfbRows(read(requestRows, w)).map((r) => r.first_byte_ms), 0.5);
const cacheRows = (rows: Row[]) => agentRows(rows).filter((r) => r.ok === 1 && r.usage_input !== null && (r.provider_kind === "anthropic" || r.provider_kind === "openai"));
const perModel = (rows: Row[]) => {
  const out: Record<string, number | null> = {};
  for (const m of new Set(rows.map((r) => r.model as string))) out[m] = cacheShare(rows.filter((r) => r.model === m));
  return out;
};

const DEFS: Record<string, Def> = {
  agent_spend_usd: { rows: requestRows, reduce: (rows) => spend(agentRows(rows), "no agent requests in range") },
  side_spend_usd: { rows: requestRows, reduce: (rows) => spend(rows.filter((r) => r.origin === "client" && r.purpose === "side"), "no side calls in range") },
  overhead_spend_usd: {
    warnDays: 7,
    rows: requestRows,
    reduce: (rows) => {
      const own = rows.filter((r) => r.origin === "commons");
      const out = spend(own, "no own calls in range");
      if (out.value === null) return out;
      const groups: Record<string, number | null> = {};
      for (const purpose of new Set(own.map((r) => String(r.purpose)))) groups[purpose] = spend(own.filter((r) => String(r.purpose) === purpose), "").value;
      const agent = spend(agentRows(rows), "").value;
      return { ...out, groups, check: agent ? out.value / agent : null };
    },
  },
  unknown_cost_rows: {
    rows: requestRows,
    reduce: (rows) => {
      const cost = costLookup(rows as CostedRow[]);
      const priced = rows.filter((r) => r.endpoint !== "count_tokens").map((r) => cost(r as CostedRow)!);
      if (!priced.length) return na("no requests in range");
      const by = (reason: string) => count(priced, (c) => c.reason === reason);
      const value = by("no_price") + by("null_usage"); // error rows: usage dropped by design, listed apart
      return { value, groups: { no_price: by("no_price"), null_usage: by("null_usage"), error: by("error") }, check: value };
    },
  },
  cache_read_share: {
    warnDays: 7, // week over week
    rows: requestRows,
    reduce: (rows, { w, read }) => {
      const mine = cacheRows(rows);
      if (!mine.length) return na("no agent rows with usage in range");
      const groups = perModel(mine);
      const value = cacheShare(mine);
      // week over week: the same length of time just before the window (read once per call, whatever the number of group keys)
      const prev = read(prevShares, { ...w, fromIso: new Date(Date.parse(w.fromIso) - w.days * DAY).toISOString(), toIso: w.fromIso });
      const drops = Object.keys(groups).filter((m) => groups[m] !== null && prev[m] != null).map((m) => (prev[m]! - groups[m]!) * 100);
      return { value, groups, check: drops.length ? Math.max(...drops) : null, ...(value === null ? { reason: "mixed provider kinds are never averaged: see the per-model groups" } : {}) };
    },
  },
  cache_breaks: {
    rows: requestRows,
    reduce: (rows, { w }) => {
      // by conversation, then seq: any order of the conversations counts the same breaks (code units, cheaper than localeCompare)
      const mine = agentRows(rows).filter((r) => r.usage_input !== null).sort((a, b) => (a.conversation_id < b.conversation_id ? -1 : a.conversation_id > b.conversation_id ? 1 : a.seq - b.seq));
      if (!mine.length) return na("no agent rows with usage in range");
      const last = new Map<string, Row>();
      let breaks = 0;
      for (const r of mine) {
        const k = `${r.conversation_id}\u0000${r.served_model}`;
        const prev = last.get(k);
        if (prev && isCacheBreak(prev as never, r as never)) breaks++;
        last.set(k, r);
      }
      return { value: breaks, check: breaks / w.days };
    },
  },
  upstream_ttfb_ms_p50: { rows: requestRows, reduce: (rows) => p(ttfbRows(rows), (r) => r.first_byte_ms, 0.5, "no successful streamed client rows in range") },
  upstream_ttfb_ms_p95: {
    rows: requestRows,
    reduce: (rows, { w, read }) => {
      const out = p(ttfbRows(rows), (r) => r.first_byte_ms, 0.95, "no successful streamed client rows in range");
      if (out.value === null) return out;
      const median = read(ttfbMedian, { ...w, fromIso: new Date(Date.parse(w.toIso) - 30 * DAY).toISOString() });
      return { ...out, check: median ? out.value / median : null };
    },
  },
  client_ttfb_ms_p95: { rows: requestRows, reduce: (rows) => p(ttfbRows(rows), (r) => (r.commons_ms === null ? null : r.commons_ms + r.first_byte_ms), 0.95, "no streamed client rows with commons_ms in range") },
  commons_added_ms_p95: {
    rows: requestRows,
    reduce: (rows) => {
      const mine = rows.filter((r) => r.origin === "client" && r.commons_ms !== null);
      const out = p(mine, (r) => r.commons_ms, 0.95, "no client rows with commons_ms in range");
      if (out.value === null) return out;
      const part = (k: string) => percentile(mine.map((r) => r[k]).filter((v) => v !== null), 0.95);
      return { ...out, groups: { identity: part("identity_ms"), route: part("route_ms"), context: part("context_ms") }, check: out.value };
    },
  },
  context_ms_p95: { rows: requestRows, reduce: (rows) => p(rows, (r) => r.context_ms, 0.95, "no request ran context retrieval in range") },
  embed_timeout_rate: {
    rows: requestRows,
    reduce: (rows) => {
      // request-path embeddings: own calls in the client's conversation, outside reflection; every failed one counts, timed out or not.
      // cv_commons (the CLI's) and cv_dashboard (preview, eval) embeddings are not the request path; they stay overhead
      const mine = rows.filter((r) => r.origin === "commons" && r.purpose === "embedding" && r.reflection_run_id === null && r.conversation_id !== "cv_commons" && r.conversation_id !== "cv_dashboard");
      const value = ratio(count(mine, (r) => r.ok === 0), mine.length);
      return value === null ? na("no request-path embeddings in range") : { value, check: value };
    },
  },
  error_rate: {
    rows: (db, w, read) => [
      ...read(requestRows, w).filter((r) => r.origin === "client"), // the request rows as they are: an event row has src "event"
      ...(db.prepare(`select 'event' as src, ev.kind, ev.code, ev.owner, ev.request_id, e.version, e.config_hash as config, coalesce(cm.profile, 'agent') as profile, c.project
          from events ev left join engine_runs e on e.id = ev.run_id left join conversation_meta cm on cm.conversation_id = ev.conversation_id left join conversations c on c.id = ev.conversation_id
          where ev.at >= ? and ev.at < ? and (ev.kind in ('refusal', 'auth') or (ev.kind = 'error' and ev.owner = 'commons' and ev.code in (select value from json_each(?))) or (ev.kind = 'error' and ev.request_id is not null))`)
        .all(w.fromIso, w.toIso, JSON.stringify(REQUEST_PATH_CODES)) as Row[]),
    ],
    reduce: (rows) => {
      const events = rows.filter((r) => r.src === "event");
      const requests = rows.filter((r) => r.src !== "event");
      const failed = new Map(requests.filter((r) => r.ok === 0).map((r) => [r.id, "unknown"]));
      // a failed row's owner is its error event's; that event is not counted again
      for (const e of events) if (e.kind === "error" && failed.has(e.request_id)) failed.set(e.request_id, e.owner);
      const refusals = events.filter((e) => e.kind !== "error");
      const own = events.filter((e) => e.kind === "error" && !failed.has(e.request_id) && e.owner === "commons" && REQUEST_PATH_CODES.includes(e.code));
      const denominator = requests.length + refusals.length;
      if (!denominator) return na("no client requests or refusals in range");
      const owners = [...failed.values(), ...refusals.map((e) => e.owner ?? "client"), ...own.map(() => "commons")];
      const groups = Object.fromEntries(["client", "provider", "commons", "unknown"].map((o) => [o, count(owners, (x) => x === o) / denominator]));
      return { value: owners.length / denominator, groups, check: groups.commons };
    },
  },
  context_status_split: {
    rows: (_, w, read) => read(turnStarts, w).filter((r) => r.status !== null),
    reduce: (rows) => {
      if (!rows.length) return na("no turn-starting request with a context status in range (memory off, or no turns)");
      const value = count(rows, (r) => r.status === "timeout" || r.status === "error") / rows.length;
      return { value, groups: shares(rows, (r) => r.status, ["ok", "cached", "empty", "timeout", "error", "skipped", "budget"]), check: value };
    },
  },
  injected_per_turn: {
    rows: (_, w, read) => read(turnStarts, w).filter((r) => r.status === "ok" || r.status === "empty"),
    reduce: (rows) => (rows.length ? { value: mean(rows.map((r) => r.injected)) } : na("no fresh retrieval in range")),
  },
  below_floor_share: {
    rows: (db, w) => {
      const stmt = db.prepare(`select ci.injected, r.conversation_id, r.served_model as model, e.version, e.config_hash as config, ${PROFILE_SQL} as profile, c.project from context_items ci join requests r on r.id = ci.request_id ${ROW_JOINS}
        where r.at >= ? and r.at < ?`);
      // a request's context items are written with it: an hour with the same requests has the same items (queries.ts, keepHours)
      return byHour(db, "context_items", REQUESTS_PER_HOUR, (a, b) => stmt.all(a, b) as Row[], w);
    },
    reduce: (rows) => (rows.length ? { value: count(rows, (r) => r.injected === 0) / rows.length } : na("no context items in range")),
  },
  judge_silent_rate: {
    rows: decisionRows,
    reduce: (rows) => {
      const asked = judged(rows);
      const value = ratio(count(asked, (r) => r.judge === "silent"), asked.length);
      return value === null ? na("the judge was not asked in range") : { value, check: value };
    },
  },
  judge_ms_p95: { rows: decisionRows, reduce: (rows) => p(judged(rows), (r) => r.judge_ms, 0.95, "the judge was not asked in range") },
  save_outcome_mix: {
    rows: decisionRows,
    reduce: (rows) => (rows.length ? { value: rows.length, groups: shares(rows, (r) => r.outcome, ["created", "updated", "unchanged", "superseded", "scheduled", "invalid", "failed"]) } : na("no save decisions in range")),
  },
  reflection_failure_rate: {
    rows: runRows,
    reduce: (rows) => {
      if (!rows.length) return na("no reflection runs in range");
      const kind = (r: Row) => r.failure ?? (r.failed > 0 ? "partial" : "ok");
      const groups = shares(rows, kind, ["parse", "save", "call", "partial"]);
      return { value: count(rows, (r) => kind(r) !== "ok") / rows.length, groups, check: groups.parse };
    },
  },
  memory_yield: {
    rows: runRows,
    reduce: (rows) => {
      const ok = rows.filter((r) => r.failure === null);
      return ok.length ? { value: mean(ok.map((r) => r.saved)) } : na("no successful reflection runs in range");
    },
  },
  memory_baseline_win_rate: {
    // the label is the annotation's (schema v3); each arm's usage is in detail_json (eval.ts)
    rows: (db) => db.prepare(`select res.passed, er.at, e.version, e.config_hash as config, json_extract(res.detail_json, '$.with_memory.usage_input') as with_input,
          json_extract(res.detail_json, '$.without_memory.usage_input') as without_input, null as model, null as profile, null as project
        from eval_results res join annotations a on a.id = res.annotation_id join eval_runs er on er.id = res.eval_run_id left join engine_runs e on e.id = er.run_id
        where a.label = 'memory_baseline'`).all() as Row[],
    reduce: (rows) => {
      if (!rows.length) return na("no memory_baseline eval results");
      const latest = rows.reduce((a, b) => (b.at > a.at ? b : a)).version;
      const mine = rows.filter((r) => r.version === latest);
      const judgedRows = mine.filter((r) => r.passed !== null); // same and pending carry no verdict
      if (!judgedRows.length) return na(`no judged memory_baseline case on version ${latest}`);
      const better = count(judgedRows, (r) => r.passed === 1) / judgedRows.length;
      const worse = count(judgedRows, (r) => r.passed === 0) / judgedRows.length;
      const extra = mean(mine.filter((r) => r.with_input !== null && r.without_input !== null).map((r) => r.with_input - r.without_input));
      return { value: better, groups: { better, worse, extra_input_tokens: extra }, check: worse - better };
    },
  },
  memory_correction_rate: {
    warnDays: 30,
    rows: (db, w, read) => [
      ...(db.prepare(`select 'audit' as src, a.action, a.reason, a.at, json_extract(a.before_json, '$.project') as before_project,
            json_extract(a.after_json, '$.state') as after_state, coalesce(json_extract(a.after_json, '$.project'), json_extract(a.before_json, '$.project')) as project,
            coalesce(json_extract(a.before_json, '$.source_conversation_id'), json_extract(a.after_json, '$.source_conversation_id')) as reflected,
            null as version, null as config, null as model, null as profile
          from memory_audit a join memory_audit_meta am on am.audit_id = a.id where am.source in ('cli', 'dashboard', 'correction') and a.at >= ? and a.at < ?`)
        .all(w.fromIso, w.toIso) as Row[]),
      ...read(runRows, w).map((r) => ({ ...r, src: "run" })),
    ],
    reduce: (rows) => {
      const saved = sum(rows.filter((r) => r.src === "run").map((r) => r.saved));
      if (!saved) return na("no memory saved by reflection in range");
      // one per user action: a restore audits both rows (the live one stays active), a move the chain (the live row is the active one),
      // a delete or an undelete every row of its chain at one instant
      let actions = 0;
      const chains = new Set<string>();
      for (const r of rows.filter((x) => x.src === "audit" && x.reflected !== null)) {
        if (r.action === "remove" || (r.action === "restore" && r.reason === "undelete")) chains.add(`${r.action}|${r.at}`);
        else if (r.action === "restore" && r.reason === null && r.after_state === "active") actions++;
        else if (r.reason === "correction" && (r.action === "supersede" || r.action === "schedule")) actions++;
        else if (r.action === "move" && r.after_state === "active" && r.before_project !== UNASSIGNED) actions++; // out of _unassigned is triage
      }
      const value = (actions + chains.size) / saved;
      return { value, check: value };
    },
  },
  unassigned_queue: {
    rows: (db) => db.prepare("select project, state, null as version, null as config, null as model, null as profile from memories").all() as Row[],
    reduce: (rows) => {
      if (!rows.length) return na("no memories");
      const value = count(rows, (r) => r.project === UNASSIGNED && r.state === "active");
      return { value, check: value };
    },
  },
  abandoned_turn_share: { rows: turnRows, reduce: (rows) => (rows.length ? { value: count(rows, (r) => r.status === "abandoned") / rows.length } : na("no turns started in range")) },
  stale_open_turns: {
    // the state now, not the window: the open turns (partial index turns_open), each start request found through the covering index by conversation.
    // Stage 3c: closed turns are no longer read, so a group key with no open turn is absent where it showed 0
    rows: (db) => db.prepare(`select t.status, r.at, r.served_model as model, e.version, e.config_hash as config, ${PROFILE_SQL} as profile, c.project
        from turns t indexed by turns_open join requests r indexed by requests_conversation on r.conversation_id = t.conversation_id and r.seq = t.started_seq ${ROW_JOINS}
        where t.status = 'open'`).all() as Row[],
    reduce: (rows, { db }) => {
      if (!rows.length && !db.prepare("select 1 from turns limit 1").get()) return na("no turns");
      const cutoff = new Date(Date.now() - DAY).toISOString();
      const value = count(rows, (r) => r.status === "open" && r.at < cutoff);
      return { value, check: value };
    },
  },
  unjoined_tool_call_share: {
    rows: (db, w) => db.prepare(`select tc.result_request_id, exists (select 1 from requests l where l.conversation_id = r.conversation_id and l.seq > r.seq) as later,
          r.served_model as model, e.version, e.config_hash as config, ${PROFILE_SQL} as profile, c.project
        from tool_calls tc join requests r on r.id = tc.request_id ${ROW_JOINS} where r.at >= ? and r.at < ?`).all(w.fromIso, w.toIso) as Row[],
    reduce: (rows) => {
      const value = ratio(count(rows, (r) => r.result_request_id === null && r.later === 1), rows.length);
      return value === null ? na("no tool calls in range") : { value, check: value };
    },
  },
  switch_rate: {
    rows: requestRows,
    reduce: (rows) => {
      const alias = rows.filter((r) => r.origin === "client" && r.route_source === "alias");
      const value = ratio(count(alias, (r) => r.switched_from !== null), alias.length);
      return value === null ? na("no alias requests in range") : { value };
    },
  },
  translation_fault_rate: {
    rows: requestRows,
    reduce: (rows) => {
      const translated = rows.filter((r) => r.translated === 1);
      const value = ratio(count(translated, (r) => r.parse_fault !== null), translated.length);
      return value === null ? na("no translated requests in range") : { value, check: value };
    },
  },
  conversation_splits: {
    rows: (db, w, read) => {
      const pairs = read(splitPairs, w);
      return (db.prepare(`select c.id, c.project, cm.profile, null as version, null as config, null as model from conversations c join conversation_meta cm on cm.conversation_id = c.id
          where cm.profile is not null and c.first_at >= ? and c.first_at < ?`).all(w.fromIso, w.toIso) as Row[]).map((r) => ({ ...r, splits: count(pairs, (x) => x.b === r.id) }));
    },
    reduce: (rows) => (rows.length ? { value: sum(rows.map((r) => r.splits)), check: sum(rows.map((r) => r.splits)) } : na("no chat conversation started in range")),
  },
  first_message_collisions: {
    rows: (db, w) => db.prepare(`select c.id, c.project, cm.profile, null as version, null as config, null as model,
          exists (select 1 from conversation_meta o where o.profile = cm.profile and o.first_text_hash = cm.first_text_hash and o.conversation_id != c.id) as collides
        from conversations c join conversation_meta cm on cm.conversation_id = c.id
        where cm.profile is not null and cm.first_text_hash is not null and c.first_at >= ? and c.first_at < ?`).all(w.fromIso, w.toIso) as Row[],
    reduce: (rows) => (rows.length ? { value: count(rows, (r) => r.collides === 1) } : na("no chat conversation started in range")),
  },
  flag_rate: {
    rows: (db, w, read) => [
      ...read(turnRows, w).map((r) => ({ ...r, src: "turn" })),
      ...(db.prepare(`select 'flag' as src, a.label, null as version, null as config, null as model, coalesce(cm.profile, 'agent') as profile, c.project from annotations a
          left join conversations c on c.id = case a.target_kind when 'conversation' then a.target_id when 'request' then (select conversation_id from requests where id = a.target_id)
            when 'turn' then (select conversation_id from turns where id = a.target_id) end
          left join conversation_meta cm on cm.conversation_id = c.id
          where a.status = 'open' and a.label != 'benchmark' and a.created_at >= ? and a.created_at < ?`).all(w.fromIso, w.toIso) as Row[]),
    ],
    reduce: (rows) => {
      const turns = count(rows, (r) => r.src === "turn");
      if (!turns) return na("no turns started in range");
      const flags = rows.filter((r) => r.src === "flag");
      const groups: Record<string, number> = {};
      for (const label of new Set(flags.map((f) => f.label as string))) groups[label] = (100 * count(flags, (f) => f.label === label)) / turns;
      return { value: (100 * flags.length) / turns, groups };
    },
  },
  redactions_per_day: {
    // §5 Record and masking: counted once per stored body that holds the value (evidence.md §5); a pre-M6 row has no count and stays out
    rows: (_, w, read) => read(requestRows, w).filter((r) => r.redactions !== null),
    reduce: (rows, { w }) => {
      if (!rows.length) return na("no request with a redaction count in range");
      const days: Record<string, number> = {};
      for (let d = w.from; d <= w.to; d = addDays(d, 1)) days[d] = 0;
      for (const r of rows) days[todayIn(w.tz, new Date(r.at))]! += r.redactions;
      return { value: sum(Object.values(days)) / w.days, groups: days };
    },
  },
  promote_failures: {
    // §5 Maintenance: the error event of a failed promotion; its maintenance.failed twin is the same failure (evidence.md §6). n/a with no pass recorded
    rows: (db, w) => db.prepare(`select ev.code, e.version, e.config_hash as config, null as model, null as profile, null as project from events ev left join engine_runs e on e.id = ev.run_id
        where ev.at >= ? and ev.at < ? and (ev.kind = 'maintenance' or ev.code = 'memory.promote_failed')`).all(w.fromIso, w.toIso) as Row[],
    reduce: (rows) => {
      if (!rows.length) return na("no maintenance pass recorded in range");
      const value = count(rows, (r) => r.code === "memory.promote_failed");
      return { value, check: value };
    },
  },
  cost_per_turn_usd_p50: { rows: turnUnits, reduce: (rows) => unitCostP(turnRowsOf(rows), 0.5, "turn") },
  cost_per_turn_usd_p95: { rows: turnUnits, reduce: (rows) => unitCostP(turnRowsOf(rows), 0.95, "turn") },
  cost_per_conversation_usd_p50: { rows: conversationUnits, reduce: (rows) => unitCostP(rows.filter((r) => r.origin === "client"), 0.5, "conversation") },
  cost_per_conversation_usd_p95: { rows: conversationUnits, reduce: (rows) => unitCostP(rows.filter((r) => r.origin === "client"), 0.95, "conversation") },
  agent_input_tokens_p50: { rows: requestRows, reduce: (rows) => p(agentRows(rows), (r) => (r.usage_input === null ? null : promptSize(r as never)), 0.5, "no agent rows with usage in range") },
  agent_input_tokens_p95: { rows: requestRows, reduce: (rows) => p(agentRows(rows), (r) => (r.usage_input === null ? null : promptSize(r as never)), 0.95, "no agent rows with usage in range") },
  base_overhead_tokens_p50: {
    rows: conversationUnits,
    reduce: (rows) => {
      const values = firstAgentInput(rows);
      return values.length ? { value: percentile(values, 0.5) } : na("no conversation started in range whose first agent row has usage");
    },
  },
  requests_per_turn_p50: { rows: turnUnits, reduce: (rows) => p(agentPerTurn(rows).map((n) => ({ n })), (r) => r.n, 0.5, "no turns started in range") },
  requests_per_turn_p95: {
    rows: turnUnits,
    reduce: (rows) => {
      const out = p(agentPerTurn(rows).map((n) => ({ n })), (r) => r.n, 0.95, "no turns started in range");
      return { ...out, check: out.value };
    },
  },
  tool_def_share: {
    // ≈: tool definitions are sent as JSON and counted at 4 bytes per token (an estimate; the page marks it "≈")
    rows: requestRows,
    reduce: (rows) => {
      const agent = agentRows(rows).filter((r) => r.usage_input !== null);
      if (!agent.length) return na("no agent rows with usage in range");
      const mine = agent.filter((r) => r.tools_bytes !== null);
      if (!mine.length) return na(BEFORE);
      return { value: ratio(sum(mine.map((r) => r.tools_bytes / 4)), sum(mine.map((r) => promptSize(r as never)))) };
    },
  },
  tools_offered_mean: {
    rows: requestRows,
    reduce: (rows) => {
      const agent = agentRows(rows);
      if (!agent.length) return na("no agent requests in range");
      const mine = agent.filter((r) => r.tools_offered !== null);
      return mine.length ? { value: mean(mine.map((r) => r.tools_offered)) } : na(BEFORE);
    },
  },
  tool_calls_by_name: { rows: toolRows, reduce: (rows) => (rows.length ? { value: rows.length, groups: perName(rows, (rs) => rs.length) } : na("no tool calls in range")) },
  tool_result_chars_p95: {
    rows: toolRows,
    reduce: (rows) => {
      const mine = withResult(rows, "result_chars");
      return Array.isArray(mine) ? { value: p95Chars(mine), groups: perName(mine, p95Chars) } : mine;
    },
  },
  tool_error_rate: {
    rows: toolRows,
    reduce: (rows) => {
      const mine = withResult(rows, "result_error");
      if (!Array.isArray(mine)) return mine;
      const value = errorRate(mine);
      return { value, groups: perName(mine, errorRate), check: value };
    },
  },
  oversized_tool_results: {
    rows: toolRows,
    reduce: (rows, { measure }) => {
      const mine = withResult(rows, "result_chars");
      if (!Array.isArray(mine)) return mine;
      const value = count(mine, (r) => r.result_chars > measure.tool_result_warn_chars);
      return { value, check: value };
    },
  },
  tool_unused_share: {
    rows: offeredRows,
    reduce: (rows) => {
      const offered = new Set(rows.filter((r) => r.src === "offered").map((r) => r.name as string));
      if (!offered.size) return na(`no tool names offered in range (${BEFORE}, or no tools)`);
      const called = new Set(rows.filter((r) => r.src === "called").map((r) => r.name as string));
      return { value: count([...offered], (n) => !called.has(n)) / offered.size };
    },
  },
  searches_per_turn_p95: {
    rows: turnToolRows,
    reduce: (rows, { measure }) => {
      const turns = new Map<string, number>();
      for (const r of rows) if (r.src === "turn") turns.set(r.unit, 0);
      for (const r of rows) if (r.src === "call" && turns.has(r.unit) && measure.search_tools.includes(r.name)) turns.set(r.unit, turns.get(r.unit)! + 1);
      if (!turns.size) return na("no turns started in range");
      const value = percentile([...turns.values()], 0.95);
      return { value, check: value };
    },
  },
  model_spend_share: {
    // value: the largest model's share (how concentrated agent spend is); groups: every served model's share of the known agent spend
    rows: requestRows,
    reduce: (rows) => {
      const mine = agentRows(rows);
      const cost = costLookup(mine as CostedRow[]);
      const by: Record<string, number> = {};
      for (const r of mine) by[r.model] = (by[r.model] ?? 0) + (cost(r as CostedRow)!.cost ?? 0);
      const total = sum(Object.values(by));
      if (!total) return na("no known agent spend in range");
      const groups = Object.fromEntries(Object.keys(by).sort().map((k) => [k, round(by[k]! / total)]));
      return { value: Math.max(...Object.values(groups)), groups };
    },
  },
  // memory Stage 1 §5: the pipeline sensors, also served together by GET /sensors and shown as "Memory pipeline" on Overview
  turns_detected: sensorCount("turns_detected"),
  reflections_run: sensorCount("reflections_run"),
  candidates_extracted: sensorCount("candidates_extracted"),
  candidates_admitted: sensorCount("candidates_admitted"),
  embed_success_rate: {
    rows: (_, w, read) => read(sensorRows, w),
    reduce: (rows) => {
      const c = rows[0] as SensorCounts | undefined;
      const value = c ? countersOf(c).embed_success_rate : null;
      return value === null ? na("no embedding calls in range") : { value };
    },
  },
  dashboard_api_ms_p95: {
    rows: (db, w) => db.prepare(`select json_extract(ev.json, '$.ms') as ms, e.version, e.config_hash as config, null as model, null as profile, null as project from events ev left join engine_runs e on e.id = ev.run_id
        where ev.kind = 'dashboard.timing' and ev.at >= ? and ev.at < ?`).all(w.fromIso, w.toIso) as Row[],
    reduce: (rows) => {
      const out = p(rows, (r) => r.ms, 0.95, "no dashboard API calls timed in range");
      return { ...out, check: out.value };
    },
  },
};

function compute(name: string, db: DatabaseSync, r: Range, group: Group | undefined, thresholds: Record<string, number>, read: Read, measure: Measure = MEASURE_DEFAULTS): MetricValue {
  const def = DEFS[name];
  if (!def) throw new Error(`unknown metric ${name}`);
  const w = windowOf(r.from, r.to, r.tz);
  const rows = read(def.rows, w);
  const out = def.reduce(rows, { db, w, read, measure });
  const result: MetricValue = { value: out.value };
  if (out.reason) result.reason = out.reason;
  if (group) {
    // grouped: the same reduction over each key's rows (a row without the key is "(none)"), the keys bucketed in one pass
    const keys = new Map<string, Row[]>();
    for (const row of rows) {
      if (row[group] === undefined) continue; // a row with no such key at all (error_rate's events have no model) stays out of the groups
      const k = row[group] == null ? "(none)" : String(row[group]);
      const list = keys.get(k);
      if (list) list.push(row);
      else keys.set(k, [row]);
    }
    result.groups = Object.fromEntries([...keys].sort(([a], [b]) => a.localeCompare(b)).map(([k, rs]) => [k, def.reduce(rs, { db, w, read, measure }).value]));
  } else if (out.groups) result.groups = out.groups;
  const threshold = thresholds[name];
  const ww = def.warnDays ? windowOf(addDays(r.to, 1 - def.warnDays), r.to, r.tz) : w;
  const check = ww.from === w.from ? out.check : def.reduce(read(def.rows, ww), { db, w: ww, read, measure }).check;
  if (threshold !== undefined) result.warn = check != null && check > threshold; // nothing to check (n/a) is no warning
  return result;
}

/** Every §8 metric, by name: one function of (db, range, group) each, warnings at DEFAULT_THRESHOLDS. */
export const METRICS: Record<string, (db: DatabaseSync, r: Range, group?: Group) => MetricValue> = Object.fromEntries(
  Object.keys(DEFS).map((name) => [name, (db: DatabaseSync, r: Range, group?: Group) => compute(name, db, r, group, DEFAULT_THRESHOLDS, share(db))]),
);

const CACHE_MS = 60_000;
const cache = new WeakMap<DatabaseSync, Map<string, { at: number; value: MetricValue }>>();

/**
 * A metric with `thresholds` over the defaults, cached 60 s per (name, range, tz, group, thresholds, measure) and database (§11.2). `read` (`share(db)`)
 * is the call's: every metric of one dashboard call given the same one reads each row source once. `measure`: `config.measure` (M10.6).
 */
export function metric(db: DatabaseSync, name: string, r: Range, group?: Group, thresholds?: Record<string, number>, read: Read = share(db), measure: Measure = MEASURE_DEFAULTS): MetricValue {
  const key = JSON.stringify([name, r.from, r.to, r.tz, group ?? null, thresholds ?? null, measure]);
  const byDb = cache.get(db) ?? cache.set(db, new Map()).get(db)!;
  const hit = byDb.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = compute(name, db, r, group, { ...DEFAULT_THRESHOLDS, ...thresholds }, read, measure);
  byDb.set(key, { at: Date.now(), value });
  return value;
}

/**
 * M10.6 §7 Tools page: tools offered per agent request and their estimated share of input, a row per tool name (calls, p95 result size,
 * error rate, oversized count), the names offered and never called, and the oversized results (ids and numbers only; `request_id` is the
 * request that carried the result). Read from the same sources as the tool metrics.
 */
export function toolsReport(db: DatabaseSync, r: Range, measure: Measure = MEASURE_DEFAULTS, read: Read = share(db)) {
  const w = windowOf(r.from, r.to, r.tz);
  const calls = read(toolRows, w);
  const answered = (rs: Row[], col: string) => rs.filter((x) => x.result_request_id !== null && x[col] !== null);
  const over = (x: Row) => x.result_chars !== null && x.result_chars > measure.tool_result_warn_chars;
  const names = [...new Set(calls.map((x) => String(x.name)))];
  const per_tool = names
    .map((name) => {
      const mine = calls.filter((x) => x.name === name);
      const sized = answered(mine, "result_chars");
      const flagged = answered(mine, "result_error");
      return { name, calls: mine.length, result_chars_p95: sized.length ? p95Chars(sized) : null, error_rate: flagged.length ? errorRate(flagged) : null, oversized: count(mine, over) };
    })
    .sort((a, b) => b.calls - a.calls || (a.name < b.name ? -1 : 1));
  const offered = new Set((read(offeredRows, w) as Row[]).filter((x) => x.src === "offered").map((x) => x.name as string));
  const called = new Set(names);
  return {
    offered_mean: metric(db, "tools_offered_mean", r, undefined, undefined, read, measure).value,
    def_share: metric(db, "tool_def_share", r, undefined, undefined, read, measure).value,
    per_tool,
    unused: [...offered].filter((n) => !called.has(n)).sort(),
    oversized: calls.filter(over).map((x) => ({ conversation_id: x.conversation_id as string, request_id: x.result_request_id as string, name: x.name as string, chars: x.result_chars as number })),
  };
}
