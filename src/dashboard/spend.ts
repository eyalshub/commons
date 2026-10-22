import type { DatabaseSync } from "node:sqlite";
import { Catalog } from "../catalog.ts";
import type { Config } from "../config.ts";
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

/** The UTC instant (ISO) at which local `date` begins in `timeZone`; DST-correct (the offset is read at the instant itself). */
export function dayStart(date: string, timeZone: string): string {
  const wall = Date.parse(`${date}T00:00:00Z`);
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const offset = (t: number) => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - Math.floor(t / 1000) * 1000;
  };
  let t = wall;
  for (let i = 0; i < 2; i++) t = wall - offset(t); // the second pass settles a guess that landed across a DST change
  return new Date(t).toISOString();
}

/** Σ known cost of the own-call rows dashboard actions made today in `timeZone` (unknown-cost rows add nothing). */
export function spentToday(db: DatabaseSync, timeZone: string, now: Date = new Date()): number {
  const today = todayIn(timeZone, now);
  // "+r.origin" keeps SQLite off requests_metrics (origin first, not covering) and on requests_window, which covers every column read
  const rows = db
    .prepare(
      `select ${PRICED_COLUMNS} from requests r ${PRICED_JOINS}
       where +r.origin = 'commons' and r.at >= ? and r.at < ? and (r.purpose like '${DASHBOARD_PURPOSE}%' or r.conversation_id = ?)`,
    )
    .all(dayStart(today, timeZone), dayStart(addDays(today, 1), timeZone), DASHBOARD_CONVERSATION) as PricedRow[];
  return priceRequests(rows, SNAPSHOT_ONLY).overhead;
}

/** D5, §10.7: a spending action passes when today's dashboard spend plus its estimate stays within dashboard.daily_spend_cap_usd. */
export function checkSpend(db: DatabaseSync, config: Config, estimateUsd: number, now?: Date): { ok: true } | { ok: false; spent: number; cap: number } {
  const spent = spentToday(db, config.timezone, now);
  const cap = config.dashboard.daily_spend_cap_usd;
  return spent + estimateUsd > cap ? { ok: false, spent, cap } : { ok: true };
}
