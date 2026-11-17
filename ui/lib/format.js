// @ts-check
// Display formats (§7.2): money, time in the browser's zone, days, metric values.

const SMALL = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumSignificantDigits: 4, roundingMode: "halfExpand" });
const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2, roundingMode: "halfExpand" });

/** null, NaN, ±Infinity → "unknown" (never $0); below $0.01 → 4 significant digits; else 2 decimals; -0 is $0.00. @param {number | null | undefined} usd */
export function money(usd) {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return "unknown";
  if (usd === 0) return USD.format(0); // -0 would print "-$0.00"
  return Math.abs(usd) < 0.01 ? SMALL.format(usd) : USD.format(usd);
}

/** The browser's IANA zone, sent as `tz` with every windowed call. */
export const browserTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** @type {Map<string, Intl.DateTimeFormat>} one formatter per zone: building one per call is slow */
const formatters = new Map();
/** @param {string} tz */
function partsFormat(tz) {
  let f = formatters.get(tz);
  if (!f) formatters.set(tz, (f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })));
  return f;
}
/** Local wall-clock parts of an instant in `tz`. @param {number} ms @param {string} tz */
function parts(ms, tz) {
  /** @type {Record<string, string>} */
  const p = {};
  for (const x of partsFormat(tz).formatToParts(ms)) p[x.type] = x.value;
  return p;
}

/** The local date `YYYY-MM-DD` of an ISO instant in `tz`. @param {string} iso @param {string} tz */
export function localDay(iso, tz) {
  const p = parts(Date.parse(iso), tz);
  return `${p.year}-${p.month}-${p.day}`;
}

/** `YYYY-MM-DD HH:MM` in `tz`; "—" for none. @param {string | null | undefined} iso @param {string} tz */
export function when(iso, tz) {
  if (!iso) return "—";
  const p = parts(Date.parse(iso), tz);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** The ISO instant a local date begins in `tz` (DST-correct). @param {string} date @param {string} tz */
export function localMidnight(date, tz) {
  const [y, m, d] = date.split("-").map(Number);
  const wall = Date.UTC(/** @type {number} */ (y), /** @type {number} */ (m) - 1, d);
  /** @param {number} ms */
  const offset = (ms) => {
    const p = parts(ms, tz);
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms;
  };
  let t = wall - offset(wall);
  t = wall - offset(t); // the offset at the guess can differ across a DST change
  return new Date(t).toISOString();
}

/** Every date from `from` to `to`, both included. @param {string} from @param {string} to */
export function dayRange(from, to) {
  const out = [];
  for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); t <= end; t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/**
 * Rows grouped by the local day of their `at` in `tz`, in date order, days without rows included between the first and the last.
 * @template {{ at: string }} T
 * @param {T[]} rows @param {string} tz
 * @returns {{ day: string, rows: T[] }[]}
 */
export function dayBuckets(rows, tz) {
  /** @type {Map<string, T[]>} */
  const by = new Map();
  for (const r of rows) {
    const d = localDay(r.at, tz);
    const list = by.get(d);
    if (list) list.push(r);
    else by.set(d, [r]);
  }
  if (!by.size) return [];
  const days = [...by.keys()].sort();
  return dayRange(/** @type {string} */ (days[0]), /** @type {string} */ (days[days.length - 1])).map((day) => ({ day, rows: by.get(day) ?? [] }));
}

const INT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const DEC = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
/** @param {number | null | undefined} n */
export const num = (n) => (n === null || n === undefined ? "—" : Number.isInteger(n) ? INT.format(n) : DEC.format(n));
/** @param {number | null | undefined} n */
export const ms = (n) => (n === null || n === undefined ? "—" : `${INT.format(n)} ms`);
/** A share 0..1 as a percentage. @param {number | null | undefined} x */
export const pct = (x) => (x === null || x === undefined ? "—" : `${(x * 100).toFixed(1)}%`);
/** @param {number | null | undefined} n */
export function bytes(n) {
  if (n === null || n === undefined) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  for (; n >= 1000 && i < units.length - 1; i++) n /= 1000;
  return `${i ? n.toFixed(1) : n} ${units[i]}`;
}

/** A §8 metric value by its unit (the name's suffix), or "n/a: <reason>". @param {string} name @param {{ value: number | null, reason?: string }} v */
export function metricText(name, v) {
  if (v.value === null) return `n/a${v.reason ? `: ${v.reason}` : ""}`;
  if (/_usd(_p\d+)?$/.test(name)) return money(v.value);
  if (name === "flag_rate") return `${num(v.value)} per 100 turns`;
  if (/_ms(_p\d+)?$/.test(name)) return ms(v.value);
  if (/(_rate|_share|_split)$/.test(name)) return pct(v.value);
  return num(v.value);
}

/** Known cost with the rows whose cost is unknown beside it: never "$0" for a sum of unknowns (§7.2). @param {number | null | undefined} known @param {number} unknownRows */
export function spendText(known, unknownRows) {
  if (known === null || known === undefined) return "unknown";
  if (unknownRows && !known) return `unknown (${unknownRows} rows)`;
  return unknownRows ? `${money(known)} + ${unknownRows} unknown` : money(known);
}
