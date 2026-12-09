import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Config } from "../config.ts";
import { priceRequests, type PricedRow } from "../cost.ts";
import { parseJson } from "../eval.ts";
import { UNASSIGNED } from "../memory/store.ts";
import { BINDING_TTL_MS } from "../router.ts";
import { todayIn } from "../time.ts";
import { addDays, dayStart, PRICED_COLUMNS, PRICED_JOINS, SNAPSHOT_ONLY, spendLimit } from "./spend.ts";

// Every list and metric query names its columns: the covering index requests_metrics and the meta tables, never request_json/response_json
// (§11.2). Only requestDetail (requests/:id) and exportAnnotations (eval.ts) read bodies, and export reads only the masked delta.

/** The profile a row belongs to (D1): the request's own, else its conversation's (own calls in a chat), else `commons` for cv_commons, else `agent`. */
export const profileSql = (conversation: string) => `coalesce(m.profile, cm.profile, case when ${conversation} = 'cv_commons' then 'commons' else 'agent' end)`;
export const PROFILE_SQL = profileSql("r.conversation_id");
/** Requests joined to everything a list or metric groups by. */
export const ROW_JOINS = `${PRICED_JOINS} left join conversation_meta cm on cm.conversation_id = r.conversation_id left join conversations c on c.id = r.conversation_id`;
/** A turn-starting request: the first request of a turn. */
export const TURN_START_JOIN = "join turns t on t.conversation_id = r.conversation_id and t.started_seq = r.seq";

export type Window = { from: string; to: string; tz: string; fromIso: string; toIso: string; days: number };

/** A local-date window [from, to] in `tz` as UTC instants [fromIso, toIso). */
export function windowOf(from: string, to: string, tz: string): Window {
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  return { from, to, tz, fromIso: dayStart(from, tz), toIso: dayStart(addDays(to, 1), tz), days };
}

/** range=1d|7d|30d ending today in `tz`. */
export function rangeWindow(range: "1d" | "7d" | "30d", tz: string, now = new Date()): Window {
  const to = todayIn(tz, now);
  return windowOf(addDays(to, 1 - Number(range.slice(0, -1))), to, tz);
}

/** Nearest-rank percentile (p in 0..1); null for no values. */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  // a Float64Array sorts numbers natively (the same order as a - b); a null among them keeps the comparator, which reads it as 0 but returns it as null
  const sorted = values.every((v) => typeof v === "number") ? Float64Array.from(values).sort() : [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

type Usage = { provider_kind?: string | null; usage_input: number | null; cache_read: number | null; cache_write: number | null };
/** §8: prompt size is input + cache_read + cache_write for anthropic, usage_input for openai (prompt_tokens already holds the cached part). */
export const promptSize = (r: Usage) => (r.provider_kind === "openai" ? r.usage_input ?? 0 : (r.usage_input ?? 0) + (r.cache_read ?? 0) + (r.cache_write ?? 0));
/** §8 cache_breaks: the next request of one conversation and model reads less than half the cache the previous one did, while its prompt grew. */
export function isCacheBreak(prev: Usage, cur: Usage): boolean {
  if (prev.usage_input === null || cur.usage_input === null) return false;
  return (cur.cache_read ?? 0) < (prev.cache_read ?? 0) / 2 && promptSize(cur) > promptSize(prev);
}

export function encodeCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`).toString("base64url");
}
/** null when the cursor is not one this API made. */
export function decodeCursor(cursor: string): { at: string; id: string } | null {
  const text = Buffer.from(cursor, "base64url").toString();
  const cut = text.indexOf("|");
  return cut > 0 ? { at: text.slice(0, cut), id: text.slice(cut + 1) } : null;
}
export type Page<T> = { items: T[]; next: string | null };
/** `rows` fetched with limit + 1: the extra row only says there is a next page. */
function pageOf<T extends Record<string, unknown>>(rows: T[], limit: number, at: keyof T): Page<T> {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, next: rows.length > limit && last ? encodeCursor(String(last[at]), String(last.id)) : null };
}
/** `(at, id)` strictly after the cursor in descending order. */
const after = (atCol: string, idCol: string) => `(${atCol} < ? or (${atCol} = ? and ${idCol} < ?))`;
const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export type CostedRow = PricedRow & { ok?: number | null };
export type RowCost = { cost: number | null; reported: boolean; reason: "no_price" | "null_usage" | "error" | null; bucket: "agent" | "side" | "overhead" };
// a row's price depends on that row alone: rows shared by the metrics of one call are priced once
const priced = new WeakMap<CostedRow, RowCost>();
/** One priced figure per row, from its engine run's snapshot (§8); count_tokens rows are never spend and get none. */
export function costOf(rows: CostedRow[]): Map<CostedRow, RowCost> {
  const billable = rows.filter((r) => r.endpoint !== "count_tokens");
  const fresh = billable.filter((r) => !priced.has(r));
  const { lines } = priceRequests(fresh, SNAPSHOT_ONLY);
  fresh.forEach((r, i) => {
    const l = lines[i]!;
    const cost = l.reported ?? l.computed;
    const nullUsage = r.usage_input === null || r.usage_output === null;
    priced.set(r, {
      cost, reported: l.reported !== null, bucket: r.origin === "commons" ? "overhead" : r.purpose == null ? "agent" : "side",
      reason: cost !== null ? null : r.ok === 0 ? "error" : nullUsage ? "null_usage" : "no_price",
    });
  });
  return new Map(billable.map((r) => [r, priced.get(r)!]));
}
/** costOf's figures as a lookup (undefined for count_tokens), for the routes that walk 100,000 rows: no Map of them is built. */
export function costLookup(rows: CostedRow[]): (r: CostedRow) => RowCost | undefined {
  costOf(rows.filter((r) => !priced.has(r)));
  return (r) => priced.get(r);
}
const round = (n: number) => Math.round(n * 1e9) / 1e9;
type Spend = { agent: number; side: number; overhead: number; unknown_rows: number };
const addCost = (s: Spend, c: RowCost) => {
  if (c.cost === null) s.unknown_rows++;
  else s[c.bucket] = round(s[c.bucket] + c.cost);
};
function spendOf(costs: Iterable<RowCost>): Spend {
  const s: Spend = { agent: 0, side: 0, overhead: 0, unknown_rows: 0 };
  for (const c of costs) addCost(s, c);
  return s;
}

// ---- hours (stage 3c) ------------------------------------------------------------------------------------

const HOUR = 3_600_000;
const SETTLED_MS = HOUR; // a request row is written when the request ends: an hour is kept only once it closed an hour ago
const IDLE_MS = 10 * 60_000; // an hour no call has read for 10 minutes is dropped
type Kept = { n: number; rows: Record<string, any>[]; used: number };
/** Per connection: each source's kept hours, and the conversations whose kept rows have no project yet. */
const hourly = new WeakMap<DatabaseSync, { sources: Map<string, Map<number, Kept>>; unprojected: Set<string> }>();
const interned = new Map<string, string>(); // a run's price snapshot, once in memory however many rows carry it; cleared with an eviction

/**
 * The reader's connection keeps the rows of window reads per closed UTC hour (the open hours and a window's partial first and last hours are
 * read live), so a later call reads only what is new. Exact: each hour is the same query over [hour, hour + 1), concatenated in time order
 * as the one query over the window returns them; every call compares each kept hour's row count with the database's and reads a changed
 * hour again. The columns read here are written with the request, but one: a conversation that starts without a project gets one later
 * (record.ts: `project = coalesce(project, excluded.project)`), so each call patches the kept rows of conversations that got one since.
 * Other connections read the database.
 */
export function keepHours(db: DatabaseSync): void {
  hourly.set(db, { sources: new Map(), unprojected: new Set() });
}

const FIXED = new Set(["cv_side", "cv_commons", "cv_dashboard"]); // own and side conversations: their project never changes after the first row
const noProject = (set: Set<string>, r: Record<string, any>) => r.project === null && r.conversation_id && !FIXED.has(r.conversation_id) && set.add(r.conversation_id);

/** `read` over [fromIso, toIso) through the hours `db` keeps (keepHours); `countSql` counts the source's rows per hour ("YYYY-MM-DDTHH", n). */
export function byHour<T>(db: DatabaseSync, source: string, countSql: string, read: (fromIso: string, toIso: string) => T[], w: { fromIso: string; toIso: string }): T[] {
  const state = hourly.get(db);
  const now = Date.now();
  const from = Date.parse(w.fromIso);
  const to = Date.parse(w.toIso);
  const first = Math.ceil(from / HOUR) * HOUR;
  const last = Math.min(Math.floor(to / HOUR) * HOUR, Math.floor((now - SETTLED_MS) / HOUR) * HOUR); // [first, last): whole closed hours
  if (!state || last <= first) return read(w.fromIso, w.toIso);
  const { sources } = state;
  const hours = sources.get(source) ?? sources.set(source, new Map()).get(source)!;
  let dropped = false;
  for (const [h, kept] of hours)
    if (kept.used < now - IDLE_MS) {
      hours.delete(h);
      dropped = true;
    }
  if (dropped) {
    interned.clear();
    // only conversations a kept row still names stay in the no-project set
    state.unprojected.clear();
    for (const s of sources.values()) for (const kept of s.values()) for (const r of kept.rows) noProject(state.unprojected, r);
  }
  if (state.unprojected.size) {
    const got = new Map((db.prepare("select id, project from conversations where project is not null and id in (select value from json_each(?))")
      .all(JSON.stringify([...state.unprojected])) as { id: string; project: string }[]).map((c) => [c.id, c.project]));
    if (got.size) for (const kept of [...sources.values()].flatMap((s) => [...s.values()])) for (const r of kept.rows) if (got.has(r.conversation_id) && "project" in r) r.project = got.get(r.conversation_id);
    for (const id of got.keys()) state.unprojected.delete(id);
  }
  const iso = (ms: number) => new Date(ms).toISOString();
  const counts = new Map((db.prepare(countSql).all(iso(first), iso(last)) as { h: string; n: number }[]).map((r) => [Date.parse(`${r.h}:00:00Z`), r.n]));
  const out: T[] = from < first ? read(w.fromIso, iso(first)) : [];
  for (let h = first; h < last; h += HOUR) {
    const n = counts.get(h) ?? 0;
    let kept = hours.get(h);
    if (!kept || kept.n !== n) {
      hours.set(h, (kept = { n, rows: n ? (read(iso(h), iso(h + HOUR)) as Record<string, any>[]) : [], used: now }));
      for (const r of kept.rows) noProject(state.unprojected, r);
    }
    kept.used = now;
    for (const r of kept.rows as T[]) out.push(r);
  }
  if (last < to) for (const r of read(iso(last), w.toIso)) out.push(r);
  return out;
}
export const REQUESTS_PER_HOUR = "select substr(at, 1, 13) as h, count(*) as n from requests where at >= ? and at < ? group by 1";

/** Rows in a window with what the lists and metrics group by (`model` = served_model, as the metrics group). */
export function windowRows(db: DatabaseSync, w: { fromIso: string; toIso: string }): (CostedRow & Record<string, any>)[] {
  const stmt = db.prepare(
    `select ${PRICED_COLUMNS}, r.served_model as model, r.served_provider, r.stream, r.first_byte_ms, r.duration_ms, r.switched_from, m.ok, m.translated, m.parse_fault,
       m.route_source, m.commons_ms, m.identity_ms, m.route_ms, m.context_ms, m.embed_ms, m.redactions, m.reflection_run_id, m.tools_offered, m.tools_bytes, e.version, e.config_hash as config, ${PROFILE_SQL} as profile, c.project
     from requests r ${ROW_JOINS} where r.at >= ? and r.at < ?`,
  );
  const read = (a: string, b: string) => {
    const rows = stmt.all(a, b) as (CostedRow & Record<string, any>)[];
    for (const r of rows) if (r.price_json) r.price_json = interned.get(r.price_json) ?? (interned.set(r.price_json, r.price_json), r.price_json);
    return rows;
  };
  return byHour(db, "requests", REQUESTS_PER_HOUR, read, w);
}

/** Turn-starting requests in a window with their context status (from the stored delta, §9.2 detail column) and grouping keys. */
export function turnStarts(db: DatabaseSync, w: { fromIso: string; toIso: string }): Record<string, any>[] {
  const stmt = db.prepare(
    `select r.id, r.conversation_id, r.at, r.served_model as model, m.context_status as status, e.version, e.config_hash as config, ${PROFILE_SQL} as profile, c.project,
       (select count(*) from context_items ci where ci.request_id = r.id and ci.injected = 1) as injected
     from requests r ${TURN_START_JOIN} ${ROW_JOINS} where r.at >= ? and r.at < ?`,
  );
  // a turn starts with a request: an hour with the same requests has the same turn starts
  return byHour(db, "turn_starts", REQUESTS_PER_HOUR, (a, b) => stmt.all(a, b) as Record<string, any>[], w);
}

const STATUSES = ["ok", "cached", "empty", "timeout", "error", "skipped", "budget"] as const;

// ---- overview --------------------------------------------------------------------------------------------

export function overview(db: DatabaseSync, config: Config, w: Window) {
  const rows = windowRows(db, w);
  const costs = costLookup(rows);
  const profiles: Record<string, { requests: number; turns: number; cost: Spend; context: Record<string, number>; open_flags: number }> = {};
  const of = (p: string) => (profiles[p] ??= { requests: 0, turns: 0, cost: { agent: 0, side: 0, overhead: 0, unknown_rows: 0 }, context: Object.fromEntries(STATUSES.map((s) => [s, 0])), open_flags: 0 });
  for (const p of ["agent", ...Object.keys(config.clients)]) of(p); // D1: every profile side by side, empty ones too
  for (const r of rows) if (r.origin === "client") of(r.profile).requests++;
  // one pass, in row order: the window's spend, each profile's and each conversation's (the same additions spendOf makes per group)
  const spend = spendOf([]);
  const byConversation = new Map<string, Spend>();
  for (const r of rows) {
    const p = of(r.profile);
    const s = byConversation.get(r.conversation_id) ?? byConversation.set(r.conversation_id, spendOf([])).get(r.conversation_id)!;
    const c = costs(r);
    if (!c) continue;
    addCost(spend, c);
    addCost(p.cost, c);
    addCost(s, c);
  }
  for (const t of turnStarts(db, w)) {
    of(t.profile).turns++;
    if (t.status) of(t.profile).context[t.status] = (of(t.profile).context[t.status] ?? 0) + 1;
  }
  // a flag on a request has that request's profile; on a turn or conversation, the conversation's
  for (const f of db.prepare(`select ${profileSql("x.cid")} as profile, count(*) as n from annotations a ${FLAG_CONVERSATION}
      left join request_meta m on a.target_kind = 'request' and m.request_id = a.target_id left join conversation_meta cm on cm.conversation_id = x.cid
      where a.status = 'open' and a.label != 'benchmark' and x.cid is not null group by 1`).all() as { profile: string; n: number }[]) of(f.profile).open_flags += f.n;
  const top = [...byConversation].map(([id, s]) => ({ id, cost: total(s), unknown_rows: s.unknown_rows })).sort((a, b) => b.cost - a.cost || a.id.localeCompare(b.id)).slice(0, 10);
  return { range: { from: w.from, to: w.to, tz: w.tz }, spend, profiles, top_conversations: top, inbox_count: inboxCount(db), storage: storage(db, config), spend_today: spendLimit(db, config) };
}
const total = (s: Spend) => round(s.agent + s.side + s.overhead);
function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return m;
}

/** An annotation's conversation (`x.cid`): its own target, or the conversation of the request or turn it targets. */
const FLAG_CONVERSATION = `join (select a2.id as aid, case a2.target_kind when 'conversation' then a2.target_id
    when 'request' then (select conversation_id from requests where id = a2.target_id) when 'turn' then (select conversation_id from turns where id = a2.target_id) end as cid
  from annotations a2) x on x.aid = a.id`;

// ---- inbox -----------------------------------------------------------------------------------------------

/** Monday 00:00 UTC of `now`'s ISO week, and its label (YYYY-Www). */
export function isoWeek(now = new Date()): { start: string; label: string } {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000);
  const thursday = new Date(start.getTime() + 3 * 86_400_000);
  const year = thursday.getUTCFullYear();
  const week = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * 86_400_000)) + 1;
  return { start: start.toISOString(), label: `${year}-W${String(week).padStart(2, "0")}` };
}

/**
 * §13 step 2: 5 turn-starting requests with an injected memory, from before this ISO week, ranked by sha256(week label + id):
 * random across requests, the same all week.
 */
export function baselineSample(db: DatabaseSync, now = new Date()): { request_id: string; conversation_id: string; at: string; memory_ids: string[] }[] {
  const week = isoWeek(now);
  // the pool starts from the requests with an injected item (partial index context_items_injected), not from every request before the week
  const pool = db
    .prepare(`select r.id, r.conversation_id, r.at from (select distinct request_id from context_items indexed by context_items_injected where injected = 1) x
      join requests r on r.id = x.request_id ${TURN_START_JOIN} where r.at < ?`)
    .all(week.start) as { id: string; conversation_id: string; at: string }[];
  const rank = (id: string) => createHash("sha256").update(`${week.label}|${id}`).digest("hex");
  const items = db.prepare("select memory_id from context_items where request_id = ? and injected = 1 order by rank");
  return pool
    .map((r) => ({ r, k: rank(r.id) }))
    .sort((a, b) => a.k.localeCompare(b.k))
    .slice(0, 5)
    .map(({ r }) => ({ request_id: r.id, conversation_id: r.conversation_id, at: r.at, memory_ids: (items.all(r.id) as { memory_id: string }[]).map((x) => x.memory_id) }));
}

function inboxCount(db: DatabaseSync): number {
  const n = (sql: string, ...a: string[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  return n("select count(*) as n from memories where project = ? and state = 'active'", UNASSIGNED) + n("select count(*) as n from annotations where status = 'open' and label != 'benchmark'") +
    n("select count(*) as n from conversations where last_failure = 'save'");
}

/** The event kinds the Errors page and the inbox's new codes list (M7 review: fallback, hook, reflection were written but never shown). */
const SHOWN_KINDS = "('error', 'refusal', 'auth', 'fallback', 'hook', 'reflection')";

export function inbox(db: DatabaseSync, now = new Date()) {
  const week = isoWeek(now);
  return {
    week: week.label,
    unassigned: db.prepare("select id, kind, title, content, updated_at from memories where project = ? and state = 'active' order by updated_at desc, id desc limit 200").all(UNASSIGNED),
    open_annotations: db.prepare("select id, target_kind, target_id, label, ref_id, note, created_at from annotations where status = 'open' and label != 'benchmark' order by created_at desc, id desc limit 200").all(),
    // first seen this week: this week's events of a (code, owner, kind) with none before (events_kind_at, events_code_at), not every event grouped
    new_error_codes: db
      .prepare(`select code, owner, kind, min(at) as first_at, max(at) as last_at, count(*) as count from events e where kind in ${SHOWN_KINDS} and code is not null
        and at >= ? and not exists (select 1 from events o where o.code = e.code and o.at < ? and o.kind = e.kind and o.owner is e.owner)
        group by code, owner, kind order by first_at desc`)
      .all(week.start, week.start),
    ui_memory: db
      .prepare(`select r.conversation_id, m.profile, count(*) as requests, max(r.at) as last_at from request_meta m join requests r on r.id = m.request_id
        where m.ui_memory = 1 and r.at >= ? group by r.conversation_id, m.profile order by last_at desc limit 200`)
      .all(week.start),
    parked: db.prepare("select id, project, last_failure, reflected_through, last_at from conversations where last_failure = 'save' order by last_at desc").all(),
    baseline_sample: baselineSample(db, now),
  };
}

// ---- conversations ---------------------------------------------------------------------------------------

export type ConversationFilter = {
  client?: string; profile?: string; project?: string; model?: string; from?: string; to?: string; has_error?: boolean; has_flag?: boolean;
  min_cost?: number; q?: string; cursor?: { at: string; id: string }; limit: number;
};
const HAS_ERROR = "exists (select 1 from requests r join request_meta m on m.request_id = r.id where r.conversation_id = c.id and m.ok = 0)";
const HAS_FLAG = `exists (select 1 from annotations a where a.status = 'open' and a.label != 'benchmark' and ((a.target_kind = 'conversation' and a.target_id = c.id)
  or (a.target_kind = 'request' and a.target_id in (select id from requests where conversation_id = c.id))
  or (a.target_kind = 'turn' and a.target_id in (select id from turns where conversation_id = c.id))))`;

/** Conversation costs per id: Σ of its rows priced by their run snapshots. */
function conversationCosts(db: DatabaseSync, ids: string[]): Map<string, Spend> {
  const rows = db.prepare(`select ${PRICED_COLUMNS}, m.ok from requests r ${PRICED_JOINS} where r.conversation_id in (select value from json_each(?))`).all(JSON.stringify(ids)) as CostedRow[];
  const costs = costOf(rows);
  const out = new Map<string, Spend>(ids.map((id) => [id, spendOf([])]));
  for (const [id, rs] of groupBy(rows, (r) => r.conversation_id)) out.set(id, spendOf(rs.map((r) => costs.get(r)).filter((c): c is RowCost => !!c)));
  return out;
}

export function listConversations(db: DatabaseSync, f: ConversationFilter): Page<Record<string, unknown>> {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const add = (sql: string, ...a: (string | number)[]) => (where.push(sql), args.push(...a));
  if (f.client) add("c.client = ?", f.client);
  if (f.profile) add("cm.profile = ?", f.profile);
  if (f.project) add("c.project = ?", f.project);
  if (f.model) add("exists (select 1 from requests r where r.conversation_id = c.id and r.served_model = ?)", f.model);
  if (f.from) add("c.last_at >= ?", f.from);
  if (f.to) add("c.first_at < ?", f.to);
  if (f.has_error !== undefined) add(f.has_error ? HAS_ERROR : `not ${HAS_ERROR}`);
  if (f.has_flag !== undefined) add(f.has_flag ? HAS_FLAG : `not ${HAS_FLAG}`);
  if (f.q) add("exists (select 1 from turns t where t.conversation_id = c.id and t.prompt_text like ? escape '\\')", like(f.q));
  const sql = `select c.id, c.client, c.client_version, cm.profile, c.project, cm.project_source, c.bound_model, c.first_at, c.last_at, c.turn_count as turns,
      c.request_count as requests, c.last_failure, (select count(*) from requests r join request_meta m on m.request_id = r.id where r.conversation_id = c.id and m.ok = 0) as errors
    from conversations c left join conversation_meta cm on cm.conversation_id = c.id
    where ${[...where, after("c.last_at", "c.id")].join(" and ")} order by c.last_at desc, c.id desc limit ?`;
  const stmt = db.prepare(sql);
  // min_cost is decided after pricing, so the scan continues past rows it drops until a page (plus one) is full
  const batch = f.min_cost === undefined ? f.limit + 1 : 200;
  let cursor = f.cursor ?? { at: "￿", id: "￿" };
  const items: Record<string, unknown>[] = [];
  for (;;) {
    const rows = stmt.all(...args, cursor.at, cursor.at, cursor.id, batch) as Record<string, any>[];
    const costs = conversationCosts(db, rows.map((r) => r.id));
    const flags = db.prepare(`select x.cid, count(*) as n from annotations a ${FLAG_CONVERSATION} where a.status = 'open' and a.label != 'benchmark' and x.cid in (select value from json_each(?)) group by x.cid`)
      .all(JSON.stringify(rows.map((r) => r.id))) as { cid: string; n: number }[];
    for (const r of rows) {
      const s = costs.get(r.id)!;
      const item = { ...r, side: r.id === "cv_side", cost: total(s), cost_unknown_rows: s.unknown_rows, flags: flags.find((x) => x.cid === r.id)?.n ?? 0 };
      if (f.min_cost === undefined || item.cost >= f.min_cost) items.push(item);
      if (items.length > f.limit) break;
    }
    const last = rows[rows.length - 1];
    if (items.length > f.limit || rows.length < batch || !last) break;
    cursor = { at: last.last_at, id: last.id };
  }
  return pageOf(items, f.limit, "last_at");
}

/** Per-request columns of a timeline (no body). */
const TIMELINE = `select r.id, r.seq, r.at, r.endpoint, r.origin, r.purpose, r.requested_model, r.served_model, r.served_provider, r.stream, r.usage_input, r.usage_output,
    r.cache_read, r.cache_write, r.cost_usd, r.first_byte_ms, r.duration_ms, r.stop_reason, r.turn_id, r.switched_from, r.compare_group, r.conversation_id,
    m.ok, m.context_status, m.profile, m.identity_source, m.route_source, m.provider_kind, m.translated, m.parse_fault, m.dropped_fields, m.lost_race, m.commons_ms, m.identity_ms,
    m.route_ms, m.context_ms, m.embed_ms, m.redactions, m.ui_memory, m.reflection_run_id, e.price_json, e.version`;

/** Context items of these requests, each linked to its memory (title and state, or deleted). */
function contextItemsOf(db: DatabaseSync, ids: string[]): Map<string, Record<string, unknown>[]> {
  const rows = db
    .prepare(`select ci.*, mm.title as memory_title, mm.state as memory_state, mm.project as memory_project from context_items ci left join memories mm on mm.id = ci.memory_id
      where ci.request_id in (select value from json_each(?)) order by ci.request_id, ci.rank`)
    .all(JSON.stringify(ids)) as Record<string, any>[];
  return groupBy(rows.map((r): Record<string, any> => ({ ...r, injected: !!r.injected, memory_deleted: r.memory_title === null })), (r) => r.request_id);
}

/** The typed error of each failed request, from its error event (request_meta has only ok). */
function errorsOf(db: DatabaseSync, ids: string[]): Map<string, Record<string, unknown>> {
  const rows = db.prepare(`select request_id, code, owner, retry, message from events where kind = 'error' and request_id in (select value from json_each(?)) order by at`).all(JSON.stringify(ids)) as Record<string, any>[];
  return new Map(rows.map((r) => [r.request_id, r]));
}

/** Why a row is hidden: it is a memory_baseline arm whose case awaits a verdict (§13 step 5). */
export const BLIND_ARM = "a memory_baseline arm awaiting its verdict: body, usage, cost and duration are hidden until POST eval/results";
/** The request ids of memory_baseline arms whose case has no verdict yet: their body, usage, cost or duration would tell which answer had the memory. */
export function blindArms(db: DatabaseSync): Set<string> {
  const rows = db.prepare(`select json_extract(res.detail_json, '$.with_memory.request_id') as w, json_extract(res.detail_json, '$.without_memory.request_id') as wo
      from eval_results res join annotations a on a.id = res.annotation_id where a.label = 'memory_baseline' and json_extract(res.detail_json, '$.verdict') is null`).all() as { w: string | null; wo: string | null }[];
  return new Set(rows.flatMap((r) => [r.w, r.wo]).filter((x): x is string => x !== null));
}
const BLINDED = { usage_input: null, usage_output: null, cache_read: null, cache_write: null, cost_usd: null, cost: null, cost_reported: false, cost_unknown_reason: null, first_byte_ms: null, duration_ms: null, cache_break: false, hidden: BLIND_ARM };

/** `prev`: the last client row with usage per served model before these rows (a later page of a timeline), for the cache-break marker. */
function timeline(db: DatabaseSync, rows: Record<string, any>[], prev = new Map<string, Record<string, any>>()): Record<string, any>[] {
  const ids = rows.map((r) => r.id);
  const blind = blindArms(db);
  const costs = costOf(rows as CostedRow[]);
  const items = contextItemsOf(db, ids);
  const errors = errorsOf(db, ids);
  return rows.map((row) => {
    const { price_json: _price, ...r } = row;
    const client = r.origin === "client";
    const before = client ? prev.get(r.served_model) : undefined;
    if (client && r.usage_input !== null) prev.set(r.served_model, r);
    const c = costs.get(row as CostedRow);
    return {
      ...r, ok: r.ok === 1, translated: !!r.translated, lost_race: !!r.lost_race, ui_memory: !!r.ui_memory, dropped_fields: parseJson(r.dropped_fields),
      cost: c?.cost ?? null, cost_reported: c?.reported ?? false, cost_unknown_reason: c?.reason ?? null,
      cache_break: !!before && isCacheBreak(before as never, r as never),
      context_items: items.get(r.id) ?? [], error: errors.get(r.id) ?? null,
      ...(blind.has(r.id) ? BLINDED : {}),
    };
  });
}

/**
 * Stage 3c: the timeline in pages of `limit` requests by seq (`after`: the last seq of the previous page). `turns`, `unturned` and `tool_calls`
 * hold the page's requests (a turn split across pages shows on each with its part); `next` pages on, null on the last page.
 */
export function conversationDetail(db: DatabaseSync, id: string, page: { after?: number; limit: number } = { limit: 50 }) {
  const conversation = db
    .prepare("select c.*, cm.profile, cm.first_text_hash, cm.project_source from conversations c left join conversation_meta cm on cm.conversation_id = c.id where c.id = ?")
    .get(id);
  if (!conversation) return null;
  const after = page.after ?? 0;
  const fetched = db.prepare(`${TIMELINE} from requests r left join request_meta m on m.request_id = r.id left join engine_runs e on e.id = m.run_id
      where r.conversation_id = ? and r.seq > ? order by r.seq limit ?`).all(id, after, page.limit + 1) as Record<string, any>[];
  const rows = fetched.slice(0, page.limit);
  const last = rows[rows.length - 1];
  // the cache-break marker compares with the model's previous client row, which may sit on an earlier page (SQLite's max(): that row's columns)
  const before = after
    ? (db.prepare(`select r.served_model, r.usage_input, r.cache_read, r.cache_write, m.provider_kind, max(r.seq) from requests r indexed by requests_conversation
          left join request_meta m on m.request_id = r.id where r.conversation_id = ? and r.seq <= ? and r.origin = 'client' and r.usage_input is not null group by r.served_model`)
        .all(id, after) as Record<string, any>[])
    : [];
  const requests = timeline(db, rows, new Map(before.map((b) => [b.served_model, b])));
  // M10.6 §6.1: the open benchmark mark of each request (its annotation id), so the page offers Add or Remove
  const marks = new Map(
    (db.prepare("select a.target_id, a.id from annotations a join requests r on r.id = a.target_id where a.target_kind = 'request' and a.label = 'benchmark' and a.status = 'open' and r.conversation_id = ?").all(id) as { target_id: string; id: string }[])
      .map((m) => [m.target_id, m.id]),
  );
  for (const r of requests) r.benchmark = marks.get(r.id) ?? null;
  const turns = (db.prepare("select id, idx, started_seq, ended_seq, prompt_text, status from turns where conversation_id = ? order by idx").all(id) as Record<string, any>[])
    .map((t) => ({ ...t, requests: requests.filter((r) => r.turn_id === t.id) }))
    .filter((t) => t.requests.length || !rows.length);
  return {
    conversation,
    turns,
    unturned: requests.filter((r) => r.turn_id === null), // side calls, own calls, count_tokens, failed requests
    tool_calls: db
      .prepare(`select tc.request_id, tc.tool_use_id, tc.name, tc.arguments_json, tc.result_request_id, tc.result_text from tool_calls tc join requests r indexed by requests_conversation on r.id = tc.request_id
        where r.conversation_id = ? and r.seq > ? and r.seq <= ? order by r.seq, tc.tool_use_id`)
      .all(id, after, last?.seq ?? after),
    next: fetched.length > page.limit && last ? encodeCursor(String(last.seq), last.id) : null,
    reflection_runs: db.prepare("select rr.*, rm.prompt_hash, rm.raw_reply_path from reflection_runs rr left join reflection_run_meta rm on rm.reflection_run_id = rr.id where rr.conversation_id = ? order by rr.at").all(id),
    events: db.prepare("select id, at, kind, code, owner, retry, message, request_id, ref_id, json from events where conversation_id = ? order by at limit 500").all(id),
  };
}

// ---- requests/:id ----------------------------------------------------------------------------------------

export const BODY_CUT = 1024 * 1024;
/** The first BODY_CUT bytes of UTF-8, ended at a code-point boundary; `length` is the whole body in bytes. */
function cut(text: string | null) {
  if (text === null) return null;
  const bytes = Buffer.from(text);
  if (bytes.length <= BODY_CUT) return { text, truncated: false, length: bytes.length };
  let end = BODY_CUT;
  while ((bytes[end]! & 0xc0) === 0x80) end--; // a continuation byte: step back to the start of its character
  return { text: bytes.subarray(0, end).toString(), truncated: true, length: bytes.length };
}

/** The one detail that reads bodies (§9.2): masked as stored, each cut at 1 MB. */
export function requestDetail(db: DatabaseSync, id: string) {
  const row = db.prepare(`${TIMELINE}, r.delta_json, r.request_json, r.response_json from requests r left join request_meta m on m.request_id = r.id left join engine_runs e on e.id = m.run_id where r.id = ?`)
    .get(id) as Record<string, any> | undefined;
  if (!row) return null;
  const { request_json, response_json, delta_json: _delta, ...rest } = row;
  const [request] = timeline(db, [rest]);
  const hidden = !!request!.hidden;
  return {
    request: { ...request, delta: parseJson(row.delta_json ?? null) },
    request_body: hidden ? null : cut(request_json), response_body: hidden ? null : cut(response_json),
    events: db.prepare("select id, at, kind, code, owner, retry, message, json from events where request_id = ? order by at").all(id),
    tool_calls: db.prepare("select tool_use_id, name, arguments_json, result_request_id, result_text from tool_calls where request_id = ? order by tool_use_id").all(id),
  };
}

/** The whole masked bodies as one JSON document (?full=1). */
export function requestBodies(db: DatabaseSync, id: string): string | null {
  const row = db.prepare("select request_json, response_json from requests where id = ?").get(id) as { request_json: string | null; response_json: string | null } | undefined;
  if (row && blindArms(db).has(id)) return JSON.stringify({ hidden: BLIND_ARM });
  return row ? `{"request":${row.request_json ?? "null"},"response":${row.response_json ?? "null"}}` : null;
}

// ---- memories --------------------------------------------------------------------------------------------

const MEMORY_COLUMNS = `mm.id, mm.kind, mm.project, mm.title, mm.content, mm.state, mm.valid_from, mm.superseded_by, mm.confidence, mm.source_conversation_id, mm.recorded_by,
  mm.embedding is not null as has_embedding, mm.created_at, mm.updated_at, mm.last_reviewed_at`;
/** A memory's source: the audit source of its first audit row (cli, dashboard, reflection, correction, maintenance), null before M6. */
const MEMORY_SOURCE = "(select am.source from memory_audit a join memory_audit_meta am on am.audit_id = a.id where a.memory_id = mm.id order by a.at, a.rowid limit 1)";

export type MemoryFilter = { project?: string; global?: boolean; unassigned?: boolean; state?: string; kind?: string; source?: string; q?: string; cursor?: { at: string; id: string }; limit: number };
export function listMemories(db: DatabaseSync, f: MemoryFilter): Page<Record<string, unknown>> {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const add = (sql: string, ...a: (string | number)[]) => (where.push(sql), args.push(...a));
  if (f.project !== undefined) add("mm.project = ?", f.project);
  if (f.global) add("mm.project is null");
  if (f.unassigned) add("mm.project = ?", UNASSIGNED);
  if (f.state) add("mm.state = ?", f.state);
  if (f.kind) add("mm.kind = ?", f.kind);
  if (f.source) add(`${MEMORY_SOURCE} = ?`, f.source);
  if (f.q) add("(mm.title like ? escape '\\' or mm.content like ? escape '\\')", like(f.q), like(f.q));
  if (f.cursor) add(after("mm.updated_at", "mm.id"), f.cursor.at, f.cursor.at, f.cursor.id);
  const rows = db
    .prepare(`select ${MEMORY_COLUMNS}, ${MEMORY_SOURCE} as source from memories mm ${where.length ? `where ${where.join(" and ")}` : ""} order by mm.updated_at desc, mm.id desc limit ?`)
    .all(...args, f.limit + 1) as Record<string, any>[];
  return pageOf(rows.map((r): Record<string, any> => ({ ...r, has_embedding: !!r.has_embedding })), f.limit, "updated_at");
}

export function memoryDetail(db: DatabaseSync, id: string) {
  const memory = db.prepare(`select ${MEMORY_COLUMNS}, ${MEMORY_SOURCE} as source from memories mm where mm.id = ?`).get(id) as Record<string, any> | undefined;
  const audit = (db.prepare(`select a.id, a.action, a.reason, a.before_json, a.after_json, a.at, am.source from memory_audit a left join memory_audit_meta am on am.audit_id = a.id
      where a.memory_id = ? order by a.at, a.rowid`).all(id) as Record<string, any>[]).map(({ before_json, after_json, ...a }) => ({ ...a, before: parseJson(before_json), after: parseJson(after_json) }));
  if (!memory && !audit.length) return null;
  const items = (db.prepare(`select ci.request_id, ci.rank, ci.score, ci.cosine, ci.keyword, ci.injected, r.conversation_id, r.at,
      (select t.id from turns t where t.conversation_id = r.conversation_id and t.started_seq = r.seq) as turn_id -- an item's request starts its turn; requests.turn_id sits after the bodies
      from context_items ci join requests r on r.id = ci.request_id
      where ci.memory_id = ? order by r.at desc limit 500`).all(id) as Record<string, any>[]).map((r) => ({ ...r, injected: !!r.injected }));
  return {
    memory: memory ? { ...memory, has_embedding: !!memory.has_embedding } : null,
    deleted: !memory, // shown as deleted, with undelete when its last change was a remove
    chain: db.prepare(`select ${MEMORY_COLUMNS} from memories mm where mm.superseded_by = ? or mm.id = ? order by mm.updated_at desc`).all(id, memory?.superseded_by ?? ""),
    audit,
    decisions: db.prepare("select id, at, run_id, source, reflection_run_id, outcome, relationship, judge, judge_ms, candidates, best_json, error_code from save_decisions where memory_id = ? order by at").all(id),
    source_conversation: memory?.source_conversation_id
      ? db.prepare("select c.id, c.client, c.project, c.first_at, c.last_at, cm.profile from conversations c left join conversation_meta cm on cm.conversation_id = c.id where c.id = ?").get(memory.source_conversation_id) ?? null
      : null,
    injected: items.filter((i) => i.injected),
    below_floor: items.filter((i) => !i.injected),
  };
}

// ---- reflection ------------------------------------------------------------------------------------------

const RUN_COLUMNS = "rr.*, rm.prompt_hash, rm.raw_reply_path, rr.failure is null and rr.failed > 0 as partial";
export function listReflectionRuns(db: DatabaseSync, f: { failure?: string; cursor?: { at: string; id: string }; limit: number }): Page<Record<string, unknown>> {
  const where: string[] = [];
  const args: string[] = [];
  if (f.failure === "partial") where.push("rr.failure is null and rr.failed > 0");
  else if (f.failure === "none") where.push("rr.failure is null and rr.failed = 0");
  else if (f.failure) where.push("rr.failure = ?"), args.push(f.failure);
  if (f.cursor) where.push(after("rr.at", "rr.id")), args.push(f.cursor.at, f.cursor.at, f.cursor.id);
  const rows = db.prepare(`select ${RUN_COLUMNS} from reflection_runs rr left join reflection_run_meta rm on rm.reflection_run_id = rr.id
      ${where.length ? `where ${where.join(" and ")}` : ""} order by rr.at desc, rr.id desc limit ?`).all(...args, f.limit + 1) as Record<string, any>[];
  return pageOf(rows.map((r): Record<string, any> => ({ ...r, partial: !!r.partial })), f.limit, "at");
}

export function reflectionRunDetail(db: DatabaseSync, id: string) {
  const run = db.prepare(`select ${RUN_COLUMNS} from reflection_runs rr left join reflection_run_meta rm on rm.reflection_run_id = rr.id where rr.id = ?`).get(id) as Record<string, any> | undefined;
  if (!run) return null;
  const calls = db.prepare(`${TIMELINE} from requests r join request_meta m on m.request_id = r.id left join engine_runs e on e.id = m.run_id
      where m.reflection_run_id = ? order by r.at`).all(id) as Record<string, any>[];
  return {
    run: { ...run, partial: !!run.partial },
    decisions: db.prepare("select id, at, source, memory_id, outcome, relationship, judge, judge_ms, candidates, best_json, error_code from save_decisions where reflection_run_id = ? order by at, id").all(id),
    requests: timeline(db, calls),
  };
}

/** The Reflection page's state (§7.1): parked conversations (as the Inbox lists them) and the latest 50 maintenance events. */
export function reflectionStatus(db: DatabaseSync) {
  return {
    parked: db.prepare("select id, project, last_failure, reflected_through, last_at from conversations where last_failure = 'save' order by last_at desc").all(),
    maintenance: db.prepare("select id, at, kind, code, message, ref_id, json from events where kind = 'maintenance' order by at desc limit 50").all(),
  };
}

// ---- cost ------------------------------------------------------------------------------------------------

export type CostGroup = "day" | "model" | "provider" | "profile" | "project" | "purpose";
export function cost(db: DatabaseSync, w: Window, group: CostGroup) {
  const rows = windowRows(db, w);
  const costs = costLookup(rows);
  const key = (r: Record<string, any>): string =>
    group === "day" ? todayIn(w.tz, new Date(r.at))
    : group === "model" ? r.served_model
    : group === "provider" ? r.served_provider
    : group === "profile" ? r.profile
    : group === "project" ? r.project ?? "(none)"
    : r.origin === "client" && r.purpose == null ? "agent" : r.purpose ?? "unknown";
  // one pass, in row order: each key's spend and its reported and priced sums (rounded once at the end, as before)
  const spend = spendOf([]);
  const byKey = new Map<string, { spend: Spend; reported: number; priced: number }>();
  const unknown: { request_id: string; conversation_id: string; at: string; model: string; reason: RowCost["reason"] }[] = [];
  for (const r of rows) {
    const c = costs(r);
    if (!c) continue;
    addCost(spend, c);
    const k = key(r);
    const g = byKey.get(k) ?? byKey.set(k, { spend: spendOf([]), reported: 0, priced: 0 }).get(k)!;
    addCost(g.spend, c);
    g.reported += c.reported ? c.cost! : 0;
    g.priced += !c.reported && c.cost !== null ? c.cost : 0;
    if (c.cost === null && unknown.length < 200) unknown.push({ request_id: r.id, conversation_id: r.conversation_id, at: r.at, model: r.served_model, reason: c.reason });
  }
  const groups = [...byKey].map(([k, g]) => ({ key: k, ...g.spend, total: total(g.spend), reported: round(g.reported), priced: round(g.priced) })).sort((a, b) => a.key.localeCompare(b.key));
  // §7.1 "prices as of each engine run": the snapshot each run priced its rows with (the latest 20 runs started before the window's end)
  const runs = (db.prepare("select id, version, started_at, price_json from engine_runs where started_at < ? order by started_at desc limit 20").all(w.toIso) as Record<string, any>[])
    .map(({ price_json, ...r }) => ({ ...r, prices: JSON.parse(price_json) as Record<string, unknown> }));
  return { range: { from: w.from, to: w.to, tz: w.tz }, group, spend, groups, unknown, runs };
}

// ---- models, compare, errors -----------------------------------------------------------------------------

export function models(db: DatabaseSync, config: Config, w: Window) {
  const rows = windowRows(db, w);
  // one pass over the client rows ("r.origin = ?" in SQL makes SQLite pick requests_metrics, which does not cover): each (model, provider)'s
  // counts and latencies, the groups in the order rows first show them
  type ModelStat = { model: string; provider: string; requests: number; errors: number; switches: number; translated: number; ttfb: number[]; durations: number[] };
  const by = new Map<string, Map<string, ModelStat>>();
  const order: ModelStat[] = [];
  for (const r of rows) {
    if (r.origin !== "client") continue;
    const inner = by.get(r.served_model) ?? by.set(r.served_model, new Map()).get(r.served_model)!;
    let m = inner.get(r.served_provider);
    if (!m) {
      inner.set(r.served_provider, (m = { model: r.served_model, provider: r.served_provider, requests: 0, errors: 0, switches: 0, translated: 0, ttfb: [], durations: [] }));
      order.push(m);
    }
    m.requests++;
    if (r.ok === 0) m.errors++;
    if (r.switched_from !== null) m.switches++;
    if (r.translated === 1) m.translated++;
    if (r.ok === 1 && r.stream === 1 && r.first_byte_ms !== null) m.ttfb.push(r.first_byte_ms);
    m.durations.push(r.duration_ms);
  }
  const stats = order.map((m) => ({
    model: m.model, provider: m.provider, requests: m.requests, errors: m.errors, error_rate: m.errors / m.requests,
    switches: m.switches, translated: m.translated, native: m.requests - m.translated,
    ttfb_ms_p50: percentile(m.ttfb, 0.5), ttfb_ms_p95: percentile(m.ttfb, 0.95), duration_ms_p95: percentile(m.durations, 0.95),
  }));
  return {
    range: { from: w.from, to: w.to, tz: w.tz },
    catalog: config.models.map((m) => ({ name: m.name, provider: m.provider, kind: config.providers[m.provider]?.kind ?? null, tier: m.tier, price: m.price ?? null })),
    aliases: config.aliases,
    // §7.1 "bindings and expiry": a binding lapses BINDING_TTL_MS after its last use (each use slides bound_at, router.ts)
    bindings: (db.prepare("select id as conversation_id, bound_model, bound_at from conversations where bound_model is not null order by bound_at desc limit 200").all() as { bound_at: string }[])
      .map((b) => ({ ...b, expires_at: new Date(Date.parse(b.bound_at) + BINDING_TTL_MS).toISOString() })),
    stats,
    compare_groups: db.prepare("select compare_group as id, count(*) as requests, min(at) as first_at from requests where compare_group is not null group by compare_group order by first_at desc limit 50").all(),
    // M7 §8: the fallback.* events in the window per model moved off (events_kind_at); the bare columns ride the row max(at) picks (SQLite's bare-column rule)
    fallbacks: db
      .prepare(
        "select json_extract(json, '$.from') as model, count(*) as count, substr(code, 10) as lastReason, max(at) as lastAt from events where kind = 'fallback' and at >= ? and at < ? group by 1 order by count desc, model",
      )
      .all(w.fromIso, w.toIso),
  };
}

export function compareGroup(db: DatabaseSync, id: string) {
  const rows = db.prepare(`${TIMELINE} from requests r left join request_meta m on m.request_id = r.id left join engine_runs e on e.id = m.run_id
      where r.compare_group = ?`).all(id) as Record<string, any>[];
  rows.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)); // read through the partial covering index requests_compare
  if (!rows.length) return null;
  return { id, requests: timeline(db, rows), annotations: db.prepare("select id, target_kind, target_id, label, note, status from annotations where compare_group = ?").all(id) };
}

export function errors(db: DatabaseSync, w: Window) {
  const stmt = db.prepare(`select at, kind, code, owner, retry, message, conversation_id, request_id from events where kind in ${SHOWN_KINDS} and at >= ? and at < ? order by at, id`);
  const perHour = `select substr(at, 1, 13) as h, count(*) as n from events where kind in ${SHOWN_KINDS} and at >= ? and at < ? group by 1`;
  const rows = byHour(db, "errors", perHour, (a, b) => stmt.all(a, b) as Record<string, any>[], w);
  const firstSeen = db.prepare("select min(at) as at from events where code = ?");
  const groups = [...groupBy(rows, (r) => `${r.code}\u0000${r.owner}\u0000${r.retry}\u0000${r.kind}`)].map(([, rs]) => {
    const by_day: Record<string, number> = {};
    for (const r of rs) {
      const day = todayIn(w.tz, new Date(r.at));
      by_day[day] = (by_day[day] ?? 0) + 1;
    }
    const { code, owner, retry, kind } = rs[0]!;
    return { code, owner, retry, kind, count: rs.length, first_seen: (firstSeen.get(code) as { at: string }).at, last_at: rs[rs.length - 1]!.at, by_day, samples: rs.slice(-5).reverse() };
  }).sort((a, b) => b.count - a.count || String(a.code).localeCompare(String(b.code)));
  return { range: { from: w.from, to: w.to, tz: w.tz }, groups };
}

// ---- annotations and eval --------------------------------------------------------------------------------

export function listAnnotations(db: DatabaseSync, f: { id?: string; status?: string; label?: string; target_kind?: string; cursor?: { at: string; id: string }; limit: number }): Page<Record<string, unknown>> {
  const where: string[] = [];
  const args: string[] = [];
  for (const k of ["id", "status", "label", "target_kind"] as const) if (f[k]) where.push(`a.${k} = ?`), args.push(f[k]!);
  if (f.cursor) where.push(after("a.created_at", "a.id")), args.push(f.cursor.at, f.cursor.at, f.cursor.id);
  // §7.2: a target or expected memory that no longer exists shows as deleted (its page offers undelete when it can)
  const rows = db.prepare(`select a.*, case when a.target_kind = 'memory' then not exists (select 1 from memories m where m.id = a.target_id) end as target_deleted,
      case when a.ref_id is not null then not exists (select 1 from memories m where m.id = a.ref_id) end as ref_deleted from annotations a ${where.length ? `where ${where.join(" and ")}` : ""} order by a.created_at desc, a.id desc limit ?`).all(...args, f.limit + 1) as Record<string, unknown>[];
  return pageOf(rows, f.limit, "created_at");
}

/** A memory_baseline case before its verdict shows A and B only: which arm had the memory (order, per-arm usage, memory ids) stays hidden (§13 step 5). */
const blind = (label: string | null, d: Record<string, unknown> | null) => (label === "memory_baseline" && d?.order && d.verdict === undefined ? { label: d.label, model: d.model, a: d.a, b: d.b } : d);

export function evalRuns(db: DatabaseSync) {
  return { items: db.prepare("select er.*, e.version from eval_runs er left join engine_runs e on e.id = er.run_id order by er.at desc, er.id desc limit 200").all() };
}

export function evalRun(db: DatabaseSync, id: string) {
  const run = db.prepare("select er.*, e.version from eval_runs er left join engine_runs e on e.id = er.run_id where er.id = ?").get(id);
  if (!run) return null;
  const results = (db.prepare(`select res.annotation_id, res.passed, res.detail_json, a.label, a.target_kind, a.target_id, a.status from eval_results res
      left join annotations a on a.id = res.annotation_id where res.eval_run_id = ? order by res.annotation_id`).all(id) as Record<string, any>[])
    .map(({ detail_json, ...r }) => ({ ...r, detail: blind(r.label, parseJson(detail_json) as Record<string, unknown> | null) }));
  return { run, results };
}

// ---- settings and storage --------------------------------------------------------------------------------

function dirBytes(dir: string): number {
  let n = 0;
  try {
    for (const f of readdirSync(dir, { withFileTypes: true })) n += f.isDirectory() ? dirBytes(join(dir, f.name)) : statSync(join(dir, f.name)).size;
  } catch {
    // no directory yet
  }
  return n;
}

/** §11.3: database and trajectories size, request rate over the last 30 days, a 30-day projection, and the warning. */
export function storage(db: DatabaseSync, config: Config) {
  const page = (sql: string) => (db.prepare(sql).get() as Record<string, number>);
  const dbBytes = page("pragma page_count").page_count! * page("pragma page_size").page_size!;
  const trajectoriesBytes = dirBytes(join(resolve(config.data_dir), "trajectories"));
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const recent = (db.prepare("select count(*) as n, min(at) as first from requests where at >= ?").get(since) as { n: number; first: string | null });
  const all = db.prepare("select count(*) as n, min(at) as first from requests").get() as { n: number; first: string | null };
  const days = all.first ? Math.max(1, (Date.now() - Date.parse(all.first)) / 86_400_000) : null;
  const bytesPerDay = days ? (dbBytes + trajectoriesBytes) / days : null;
  return {
    db_bytes: dbBytes, trajectories_bytes: trajectoriesBytes, requests_per_day_30d: recent.n / 30, bytes_per_day: bytesPerDay,
    projected_bytes_30d: bytesPerDay === null ? null : Math.round(dbBytes + trajectoriesBytes + 30 * bytesPerDay),
    warn: dbBytes + trajectoriesBytes > config.dashboard.storage_warn_gb * 1e9,
  };
}

const COUNTS_MS = 60_000;
const counted = new WeakMap<DatabaseSync, { at: number; rows: Map<string, number> }>();
/** Each table's count(*), kept 60 s per database as the metrics are (a count walks a whole index: seconds on the large tables at §11.1 scale). */
function rowCounts(db: DatabaseSync, tables: string[]): Map<string, number> {
  const hit = counted.get(db);
  if (hit && Date.now() - hit.at < COUNTS_MS && tables.every((t) => hit.rows.has(t))) return hit.rows;
  const rows = new Map(tables.map((name) => [name, (db.prepare(`select count(*) as n from "${name}"`).get() as { n: number }).n]));
  counted.set(db, { at: Date.now(), rows });
  return rows;
}

/** Read-only config with the presence of each key and token, never their text (§10.6); table bytes only with `sizes` (dbstat walks every page: 1.8 s at 600 MB). */
export function settings(db: DatabaseSync, config: Config, sizes = false) {
  const providers = Object.fromEntries(Object.entries(config.providers).map(([k, p]) => [k, { kind: p.kind, url: p.url ?? null, key: !!p.key }]));
  const clients = Object.fromEntries(Object.entries(config.clients).map(([k, c]) => [k, { mode: c.mode, project: c.project ?? null, side_models: c.side_models, session_header: c.session_header ?? null, token: !!c.token }]));
  const tables = (db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like 'memories_fts_%' order by name").all() as { name: string }[]).map((t) => t.name);
  let bytes: Record<string, number> = {};
  if (sizes)
    try {
      bytes = Object.fromEntries((db.prepare("select name, sum(pgsize) as bytes from dbstat group by name").all() as { name: string; bytes: number }[]).map((r) => [r.name, r.bytes]));
    } catch {
      // dbstat is not compiled into this SQLite: rows only
    }
  return {
    config: { ...config, providers, clients },
    runs: db.prepare("select id, kind, command, started_at, version, git_sha, config_hash from engine_runs order by started_at desc limit 50").all(),
    tables: [...rowCounts(db, tables)].map(([name, rows]) => ({ name, rows, bytes: bytes[name] ?? null })),
    storage: storage(db, config),
  };
}
