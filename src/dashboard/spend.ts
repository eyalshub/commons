import type { DatabaseSync } from "node:sqlite";
import { Catalog, type Format } from "../catalog.ts";
import type { Config } from "../config.ts";
import type { EventInput } from "../events.ts";
import { priceRequests, type PricedRow } from "../cost.ts";
import { todayIn } from "../time.ts";

/** A dashboard action's own calls carry a purpose with this prefix, or are recorded in DASHBOARD_CONVERSATION (Stage 3b writes them). */
export const DASHBOARD_PURPOSE = "dashboard.";
export const DASHBOARD_CONVERSATION = "cv_dashboard";

/** Prices from each row's engine-run snapshot only (M6 §8): a row with no snapshot entry stays unknown, never priced at today's catalog. */
export const SNAPSHOT_ONLY = new Catalog({ providers: {}, models: [], aliases: {}, defaults: {} } as unknown as Config);

/** The columns priceRequests reads, never a body: a list or metric query selects these (covering index requests_metrics plus the meta tables). */
export const PRICED_COLUMNS = `r.id, r.conversation_id, r.seq, r.at, r.endpoint, r.origin, r.purpose, r.served_model, r.usage_input, r.usage_output,
  r.cache_read, r.cache_write, r.cost_usd, m.provider_kind, e.price_json`;
export const PRICED_JOINS = "left join request_meta m on m.request_id = r.id left join engine_runs e on e.id = m.run_id";

/** YYYY-MM-DD plus `days`. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

const formats = new Map<string, Intl.DateTimeFormat>(); // one per zone, as time.ts keeps them: building one costs more than using it

/** The UTC instant (ISO) at which local `date` begins in `timeZone`; DST-correct (the offset is read at the instant itself). */
export function dayStart(date: string, timeZone: string): string {
  const wall = Date.parse(`${date}T00:00:00Z`);
  let fmt = formats.get(timeZone);
  if (!fmt)
    formats.set(timeZone, (fmt = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })));
  const offset = (t: number) => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - Math.floor(t / 1000) * 1000;
  };
  let t = wall;
  for (let i = 0; i < 2; i++) t = wall - offset(t); // the second pass settles a guess that landed across a DST change
  return new Date(t).toISOString();
}

/**
 * An unpriced embedding call counts this much (estimate and spend): a 2,000-character query costs well under $0.0001 at any current
 * embedding price. Completions have no bound: one to an unpriced model is refused before the call (estimateUsd null).
 */
export const EMBED_BOUND_USD = 0.001;

/** A completion's estimate before the call: input at 3 characters per token (rounded up, so high for prose and code) plus `outputTokens`; null without an in and out price. */
export function estimateUsd(catalog: Catalog, model: string, format: Format, inputChars: number, outputTokens: number): number | null {
  let price;
  try {
    price = catalog.price(catalog.resolve(model, format).model);
  } catch {
    return null; // a name the catalog cannot resolve has no price either
  }
  if (price?.in === undefined || price.out === undefined) return null;
  return (Math.ceil(inputChars / 3) * price.in + outputTokens * price.out) / 1e6;
}

/** An embedding's estimate: priced when the model is in the catalog, else EMBED_BOUND_USD. */
export function embedUsd(catalog: Catalog, model: string, inputChars: number): number {
  const price = catalog.price(model)?.in;
  return price === undefined ? EMBED_BOUND_USD : (Math.ceil(inputChars / 3) * price) / 1e6;
}

/** Σ cost of the own-call rows dashboard actions made today in `timeZone`: known cost, plus EMBED_BOUND_USD per unpriced embedding; other unknown rows (a failed call, usage dropped) add nothing. */
export function spentToday(db: DatabaseSync, timeZone: string, now: Date = new Date()): number {
  const today = todayIn(timeZone, now);
  // "+r.origin" keeps SQLite off requests_metrics (origin first, not covering) and on requests_window, which covers every column read
  const rows = db
    .prepare(
      `select ${PRICED_COLUMNS} from requests r ${PRICED_JOINS}
       where +r.origin = 'commons' and r.at >= ? and r.at < ? and (r.purpose like '${DASHBOARD_PURPOSE}%' or r.conversation_id = ?)`,
    )
    .all(dayStart(today, timeZone), dayStart(addDays(today, 1), timeZone), DASHBOARD_CONVERSATION) as PricedRow[];
  const priced = priceRequests(rows, SNAPSHOT_ONLY);
  const unpricedEmbeddings = rows.filter((r, i) => r.endpoint === "embeddings" && priced.lines[i]?.unknown).length; // no count_tokens row here: lines align with rows
  return priced.overhead + unpricedEmbeddings * EMBED_BOUND_USD;
}

/** D5, §10.7: a spending action passes when today's dashboard spend plus its estimate stays within dashboard.daily_spend_cap_usd. */
export function checkSpend(db: DatabaseSync, config: Config, estimateUsd: number, now?: Date): { ok: true } | { ok: false; spent: number; cap: number } {
  const spent = spentToday(db, config.timezone, now);
  const cap = config.dashboard.daily_spend_cap_usd;
  return spent + estimateUsd > cap ? { ok: false, spent, cap } : { ok: true };
}

/**
 * Today's priced cost in `timeZone` of every row except dashboard own calls (M11 §6.4 / M10.5 §2.1). Without `catalog` (reports)
 * a row with an unknown price counts 0. A guard passes `catalog`: a row its snapshot cannot price is priced at today's catalog,
 * so a model whose price was added later is not free against the cap; a row no price covers still counts 0.
 */
export function spentTodayAll(db: DatabaseSync, timeZone: string, now: Date = new Date(), catalog?: Catalog): number {
  const today = todayIn(timeZone, now);
  const rows = (
    db
      .prepare(
        `select ${PRICED_COLUMNS} from requests r ${PRICED_JOINS}
       where r.at >= ? and r.at < ? and coalesce(r.purpose, '') not like '${DASHBOARD_PURPOSE}%' and r.conversation_id != ?`,
      )
      .all(dayStart(today, timeZone), dayStart(addDays(today, 1), timeZone), DASHBOARD_CONVERSATION) as PricedRow[]
  ).filter((r) => r.endpoint !== "count_tokens"); // priceRequests skips these without a line: filtered, its lines align with rows
  const priced = priceRequests(rows, SNAPSHOT_ONLY);
  let spent = priced.agent + priced.side + priced.overhead;
  if (catalog) {
    const gaps = rows.filter((_, i) => priced.lines[i]!.unknown).map((r) => ({ ...r, price_json: null }));
    const again = priceRequests(gaps, catalog);
    spent += again.agent + again.side + again.overhead;
  }
  return spent;
}

/** The event a user's "allow more today" writes (M10.5 §2.3): each one raises that local day's limit by its `usd`. */
export const SPEND_ALLOWED = "spend.allowed";

export type SpendLimit = { day: string; spent: number; warn_usd: number | null; hard_usd: number | null; allowed_usd: number; limit_usd: number | null };

/** Today's spend against `spend.warn_usd` and the day's limit: `hard_usd` plus today's allowances (null = no limit). `catalog`: see spentTodayAll. */
export function spendLimit(db: DatabaseSync, config: Config, now: Date = new Date(), catalog?: Catalog): SpendLimit {
  const tz = config.timezone;
  const day = todayIn(tz, now);
  const { warn_usd, hard_usd } = config.spend ?? { warn_usd: null, hard_usd: null };
  const { allowed } = db
    .prepare("select coalesce(sum(json_extract(json, '$.usd')), 0) as allowed from events where code = ? and json_extract(json, '$.day') = ?")
    .get(SPEND_ALLOWED, day) as { allowed: number }; // by the day the user allowed it for, not by the row's time
  return { day, spent: spentTodayAll(db, tz, now, catalog), warn_usd, hard_usd, allowed_usd: allowed, limit_usd: hard_usd === null ? null : hard_usd + allowed };
}

/** The user's approval to spend `usd` more today. */
export function allowSpend(config: Config, usd: number, event: (e: EventInput) => void, now: Date = new Date()): void {
  event({ kind: "maintenance", code: SPEND_ALLOWED, owner: "user", json: { usd, day: todayIn(config.timezone, now) } });
}
