// @ts-check
// Cost (§7.1): where does money go? By day, model, provider, profile, project or purpose; reported, priced and unknown; unknown rows with their
// reason; the prices each engine run priced its rows with. Unknown is never $0 (§7.2).
import { html, Load, table, facts, figure, whenCell } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { dayRange, money, num, spendText, when } from "../lib/format.js";
import { stackedBar } from "../lib/chart.js";

export const GROUPS = ["day", "model", "provider", "profile", "project", "purpose"];
const RANGES = [["1d", "Today"], ["7d", "7 days"], ["30d", "30 days"]];
const REASONS = /** @type {Record<string, string>} */ ({ no_price: "no price for the model", null_usage: "usage not reported", error: "the call failed" });
const cellNum = (/** @type {string} */ text) => ({ text, cls: "num" });

/** One row per group key: agent, side, overhead, the total with its unknown rows, reported and priced sums. @param {any[]} groups @param {string} group @returns {import("../lib/view.js").TableModel} */
export const costTable = (groups, group) => ({
  columns: [group[0]?.toUpperCase() + group.slice(1), "Agent (known)", "Side (known)", "Overhead (known)", "Total", "Reported", "Priced", "Unknown rows"],
  rows: groups.map((g) => ({
    key: g.key,
    cells: [
      g.key ?? "(none)", cellNum(money(g.agent)), cellNum(money(g.side)), cellNum(money(g.overhead)), cellNum(spendText(g.total, g.unknown_rows)),
      cellNum(money(g.reported)), cellNum(money(g.priced)), cellNum(num(g.unknown_rows)),
    ],
  })),
  empty: "No request in this range. Every request through Commons, and Commons' own calls, are priced here.",
});

/** Rows whose cost is unknown, with the reason. @param {any[]} unknown @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const unknownTable = (unknown, tz) => ({
  columns: ["At", "Request", "Model", "Why unknown"],
  rows: unknown.map((u) => ({ key: u.request_id, href: u.conversation_id ? link("conversations", u.conversation_id) : undefined, cells: [whenCell(u.at, tz), u.request_id, u.model ?? "—", REASONS[u.reason] ?? u.reason ?? "—"] })),
  empty: "Every row in this range has a known cost.",
});

/** $ per million tokens, or "—" when the model has no such price. @param {number | null | undefined} p */
const perM = (p) => (p === null || p === undefined ? "—" : `$${p}`);

/** The price snapshot of each engine run: one row per run and model. @param {any[]} runs @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const priceTable = (runs, tz) => ({
  columns: ["Run", "Version", "Started", "Model", "In / M", "Out / M", "Cache read / M", "Cache write / M"],
  rows: runs.flatMap((r) =>
    Object.entries(r.prices ?? {}).map(([model, p]) => ({
      key: `${r.id}|${model}`,
      cells: [r.id, r.version, when(r.started_at, tz), model, cellNum(perM(p?.in)), cellNum(perM(p?.out)), cellNum(perM(p?.cache_read)), cellNum(perM(p?.cache_write))],
    })),
  ),
  empty: "No engine run with a price: models without a price in commons.yaml are priced unknown.",
});

/** The chart's data: agent / side / overhead per key; days fill the range's gaps. @param {any} cost */
export function costSeries(cost) {
  const by = new Map((cost.groups ?? []).map((/** @type {any} */ g) => [g.key, g]));
  const labels = cost.group === "day" ? dayRange(cost.range.from, cost.range.to) : [...by.keys()];
  return { labels, series: ["agent", "side", "overhead"].map((k) => ({ name: k, values: labels.map((l) => /** @type {any} */ (by.get(l))?.[k] ?? 0) })) };
}

/** The page body for one answer (exported for the XSS test). @param {any} cost @param {string} tz */
export function view(cost, tz) {
  const s = cost.spend;
  const { labels, series } = costSeries(cost);
  return html`${facts([
      ["Total", spendText(Math.round((s.agent + s.side + s.overhead) * 1e6) / 1e6, s.unknown_rows)],
      ["Agent (known)", money(s.agent)], ["Side models (known)", money(s.side)], ["Commons overhead (known)", money(s.overhead)], ["Rows of unknown cost", num(s.unknown_rows)],
    ])}
    <ul class="legend">${series.map((x, i) => html`<li><span class=${`key s${i}`}></span>${x.name}</li>`)}</ul>
    ${figure(stackedBar({ title: `Known cost by ${cost.group}`, labels, series, format: money }))}
    ${table(costTable(cost.groups, cost.group))}
    <p>Saved by routing ${typeof cost.saved_usd === "number" ? money(cost.saved_usd) : "n/a"} · <a href=${link("routing", null)}>Routing →</a></p>
    <h2>Unknown cost</h2>
    <p class="muted">Rows priced unknown are counted, never as $0. Up to 200 shown; a row opens its conversation.</p>
    ${table(unknownTable(cost.unknown, tz))}
    <h2>Prices as of each engine run</h2>
    <p class="muted">The snapshots of the latest 20 engine runs started by the end of this range, in dollars per million tokens. Each request is priced with the snapshot of the run that served it; a reported cost wins over it.</p>
    ${table(priceTable(cost.runs ?? [], tz))}`;
}

/** @param {import("../app.js").PageProps} p */
export function Cost({ state, tz }) {
  const range = ["1d", "7d", "30d"].includes(state.range ?? "") ? /** @type {string} */ (state.range) : "7d";
  const group = GROUPS.includes(state.group ?? "") ? /** @type {string} */ (state.group) : "day";
  return html`<h1>Cost</h1>
    <nav class="seg" aria-label="Range">${RANGES.map(([k, label]) => html`<a href=${link("cost", null, { range: k, group })} aria-current=${k === range ? "true" : undefined}>${label}</a>`)}</nav>
    <nav class="seg" aria-label="Group by">${GROUPS.map((g) => html`<a href=${link("cost", null, { range, group: g })} aria-current=${g === group ? "true" : undefined}>${g}</a>`)}</nav>
    <${Load} load=${() => get("cost", { range, tz, group })} poll view=${(/** @type {any} */ d) => view(d, tz)} />`;
}
