// @ts-check
// Overview (§7.1): healthy? what did it cost? §8 tiles with warnings, spend by day, the D1 client comparison, the memory pipeline today, top conversations, Inbox count, storage.
import { html, Load, table, facts, figure } from "../lib/view.js";
import { get, post } from "../lib/api.js";
import { link } from "../lib/url.js";
import { bytes, dayRange, metricText, money, num, pct, spendText } from "../lib/format.js";
import { stackedBar } from "../lib/chart.js";

/** D1: the two chat UIs and the agent are always side by side, in this order. */
export const D1_COLUMNS = ["librechat", "openwebui", "agent"];
const STATUSES = ["ok", "cached", "empty", "timeout", "error", "skipped", "budget"];
const RANGES = [["1d", "Today"], ["7d", "7 days"], ["30d", "30 days"]];

/** @typedef {{ requests: number, turns: number, cost: { agent: number, side: number, overhead: number, unknown_rows: number }, context: Record<string, number>, open_flags: number }} ProfileFigures */

const cellNum = (/** @type {string} */ text) => ({ text, cls: "num" });

/**
 * The D1 comparison as a table model: librechat, openwebui and agent first (zero when the window has no rows), then any other profile.
 * @param {Record<string, ProfileFigures>} profiles
 * @returns {import("../lib/view.js").TableModel}
 */
export function profileTable(profiles) {
  const cols = [...D1_COLUMNS, ...Object.keys(profiles).filter((p) => !D1_COLUMNS.includes(p)).sort()];
  const zero = { requests: 0, turns: 0, cost: { agent: 0, side: 0, overhead: 0, unknown_rows: 0 }, context: {}, open_flags: 0 };
  const of = (/** @type {string} */ p) => profiles[p] ?? zero;
  /** @param {string} label @param {(f: ProfileFigures) => string} value */
  const row = (label, value) => ({ key: label, cells: [label, ...cols.map((p) => cellNum(value(of(p))))] });
  const statusTotal = (/** @type {ProfileFigures} */ f) => STATUSES.reduce((s, k) => s + (f.context[k] ?? 0), 0);
  return {
    columns: ["", ...cols],
    rows: [
      row("Requests", (f) => num(f.requests)),
      row("Turns", (f) => num(f.turns)),
      row("Cost", (f) => spendText(Math.round((f.cost.agent + f.cost.side + f.cost.overhead) * 1e6) / 1e6, f.cost.unknown_rows)),
      ...STATUSES.map((s) =>
        row(`Context ${s}`, (f) => {
          const n = f.context[s] ?? 0;
          return n ? `${num(n)} (${pct(n / statusTotal(f))})` : "0";
        }),
      ),
      row("Open flags", (f) => num(f.open_flags)),
    ],
  };
}

/** §8 tiles in the API's order: value by unit, a warning said in text as well as colour. @param {Record<string, { value: number | null, reason?: string, warn?: boolean }>} metrics */
export function metricTiles(metrics) {
  return Object.entries(metrics).map(([name, v]) => ({ name, label: name.replaceAll("_", " "), text: metricText(name, v), warn: !!v.warn, na: v.value === null }));
}

/**
 * M10.6 §7: the "cost per question" tile, cost_per_turn_usd_p50 with p95 beside it (a turn is a question and its tool loop).
 * @param {Record<string, { value: number | null, reason?: string }>} metrics
 */
export function questionTile(metrics) {
  const p50 = metrics.cost_per_turn_usd_p50 ?? { value: null, reason: "not served" }, p95 = metrics.cost_per_turn_usd_p95 ?? { value: null };
  const text = p50.value === null ? metricText("cost_per_turn_usd_p50", p50) : `${money(p50.value)} · p95 ${p95.value === null ? "n/a" : money(p95.value)}`;
  return { name: "cost_per_question", label: "cost per question (median)", text, warn: false, na: p50.value === null };
}

/** Top conversations by known cost, unknown rows beside it (never $0 for unknowns). @param {{ id: string, cost: number, unknown_rows: number }[]} top @returns {import("../lib/view.js").TableModel} */
export const topTable = (top) => ({
  columns: ["Conversation", "Cost"],
  rows: top.map((c) => ({ key: c.id, href: link("conversations", c.id), cells: [c.id, cellNum(spendText(c.cost, c.unknown_rows))] })),
  empty: "No conversation had a request in this range. Requests through Commons (Claude Code, LibreChat, Open WebUI) fill this list.",
});

/** @param {ReturnType<typeof metricTiles>[number]} t */
const tile = (t) => html`<div class=${`tile${t.warn ? " warn" : ""}`}>
  <div class="name">${t.label}${t.warn ? " · warning" : ""}</div>
  <div class=${`value${t.na ? " na" : ""}`}>${t.text}</div>
</div>`;

/** Spend by local day, agent / side / overhead stacked, from `cost?group=day`. @param {any} cost @param {{ from: string, to: string }} range */
function spendChart(cost, range) {
  const by = new Map((cost.groups ?? []).map((/** @type {any} */ g) => [g.key, g]));
  const labels = dayRange(range.from, range.to);
  const series = ["agent", "side", "overhead"].map((k) => ({ name: k, values: labels.map((d) => /** @type {any} */ (by.get(d))?.[k] ?? 0) }));
  return html`<ul class="legend">${series.map((s, i) => html`<li><span class=${`key s${i}`}></span>${s.name}</li>`)}</ul>${figure(stackedBar({ title: "Spend per day (known cost)", labels, series, format: money }))}`;
}

/**
 * M10.5 §2.4: today's spend of every request against spend.warn_usd and the day's limit; over the limit, a form to allow more today.
 * @param {{ day: string, spent: number, warn_usd: number | null, hard_usd: number | null, allowed_usd: number, limit_usd: number | null }} t
 */
export function spendToday(t) {
  const over = t.limit_usd !== null && t.spent >= t.limit_usd;
  const warn = t.warn_usd !== null && t.spent >= t.warn_usd;
  const levels = [t.warn_usd !== null ? `warn ${money(t.warn_usd)}` : null, t.limit_usd !== null ? `limit ${money(t.limit_usd)}${t.allowed_usd ? ` (${money(t.allowed_usd)} allowed today)` : ""}` : "no limit"];
  /** @param {SubmitEvent} e */
  const allow = async (e) => {
    e.preventDefault();
    const usd = Number(new FormData(/** @type {HTMLFormElement} */ (e.currentTarget)).get("usd"));
    if (!(usd > 0) || !confirm(`Allow ${money(usd)} more spend today (${t.day})? Requests stop again once it is spent.`)) return;
    try {
      await post("spend/allow", { usd });
    } catch (err) {
      alert(/** @type {Error} */ (err).message);
    }
  };
  return html`<p class=${over || warn ? "bad" : "muted"}>Spent today (${t.day}, every request): ${money(t.spent)} · ${levels.filter(Boolean).join(" · ")}${over ? " · new requests are refused" : warn ? " · over the warning level" : ""}</p>
    ${over ? html`<form class="row" onSubmit=${allow}><label>Allow more today (USD) <input name="usd" type="number" min="0.01" max="100" step="0.01" value=${t.hard_usd ?? 1} /></label> <button type="submit">Allow more today</button></form>` : null}`;
}

/**
 * Memory Stage 1c: today's five pipeline counters (`GET /sensors`), as facts; the embedding rate n/a with no call today.
 * @param {{ turns_detected: number, reflections_run: number, candidates_extracted: number, candidates_admitted: number, embed_success_rate: number | null }} t
 * @returns {[string, string][]}
 */
export const pipelineFacts = (t) => [
  ["Turns detected", num(t.turns_detected)], ["Reflections run", num(t.reflections_run)], ["Candidates extracted", num(t.candidates_extracted)],
  ["Candidates admitted", num(t.candidates_admitted)], ["Embedding success", t.embed_success_rate === null ? "n/a (no calls today)" : pct(t.embed_success_rate)],
];

/** The page body for one answer of each read (exported for the XSS test). @param {{ overview: any, metrics: any, cost: any, sensors?: any }} d */
export function view({ overview: o, metrics, cost, sensors }) {
  const tiles = metricTiles(metrics.metrics);
  const warned = tiles.filter((t) => t.warn).length;
  const s = o.storage;
  return html`
    <p class=${warned ? "warn tile" : "muted"}>${warned ? `${warned} metric${warned > 1 ? "s" : ""} over the warning threshold (marked "warning" below).` : "No metric over its warning threshold in this range."}</p>
    <h2>Spend</h2>
    ${facts([
      ["Total", spendText(Math.round((o.spend.agent + o.spend.side + o.spend.overhead) * 1e6) / 1e6, o.spend.unknown_rows)],
      ["Agent (known)", money(o.spend.agent)], ["Side models (known)", money(o.spend.side)], ["Commons overhead (known)", money(o.spend.overhead)],
    ])}
    <div class="tiles">${tile(questionTile(metrics.metrics))}</div>
    ${spendToday(o.spend_today)}
    ${spendChart(cost, o.range)}
    <h2>Clients side by side</h2>
    <p class="muted">LibreChat and Open WebUI (chat profiles) and the agent (requests with no profile), ${o.range.from} to ${o.range.to}. Turns and context status count turn-starting requests; cost is known cost, unknown rows beside it.</p>
    ${table(profileTable(o.profiles))}
    ${sensors ? html`<h2>Memory pipeline (today)</h2>
      ${sensors.alerts.length ? html`<p class="warn tile">${sensors.alerts.map((/** @type {{ message: string }} */ a) => a.message).join(" ")}</p>` : html`<p class="muted">No pipeline alert in the last 24 hours.</p>`}
      ${facts(pipelineFacts(sensors.today))}` : null}
    <h2>Metrics</h2>
    <div class="tiles">${tiles.map(tile)}</div>
    <h2>Top conversations by cost</h2>
    ${table(topTable(o.top_conversations))}
    <h2>Inbox and storage</h2>
    ${facts([
      ["Inbox", html`<a href=${link("inbox")}>${o.inbox_count ? `${num(o.inbox_count)} items need you` : "nothing waiting"}</a>`],
      ["Database", bytes(s.db_bytes)], ["Trajectories", bytes(s.trajectories_bytes)],
      ["Requests per day (30 d)", num(Math.round(s.requests_per_day_30d * 10) / 10)], ["Growth per day", bytes(s.bytes_per_day)],
      ["Projected in 30 days", html`<span class=${s.warn ? "bad" : ""}>${bytes(s.projected_bytes_30d)}${s.warn ? " · over storage_warn_gb" : ""}</span>`],
    ])}`;
}

/** @param {import("../app.js").PageProps} p */
export function Overview({ state, tz }) {
  const range = ["1d", "7d", "30d"].includes(state.range ?? "") ? /** @type {string} */ (state.range) : "7d";
  const load = async () => {
    const [overview, metrics, cost, sensors] = await Promise.all([get("overview", { range, tz }), get("metrics", { range, tz }), get("cost", { range, tz, group: "day" }), get("sensors").catch(() => null)]); // a failed /sensors leaves the rest of Overview working (no pipeline section)
    return { overview, metrics, cost, sensors };
  };
  return html`<h1>Overview</h1>
    <nav class="seg" aria-label="Range">${RANGES.map(([k, label]) => html`<a href=${link("overview", null, { range: k })} aria-current=${k === range ? "true" : undefined}>${label}</a>`)}</nav>
    <${Load} load=${load} poll view=${view} />`;
}
