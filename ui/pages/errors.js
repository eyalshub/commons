// @ts-check
// Errors (§7.1): what fails, whose fault? Error, refusal and auth events grouped by code, owner and retry; first and last seen; the trend by day;
// the latest samples, each linked to its conversation.
import { html, Load, table, figure, whenCell } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { dayRange, num, when } from "../lib/format.js";
import { stackedBar } from "../lib/chart.js";

const RANGES = [["1d", "Today"], ["7d", "7 days"], ["30d", "30 days"]];
const TOP = 6; // the chart draws the six largest groups (s0…s5); the table lists all

/** One row per group: code, kind, owner, retry, count, first seen (ever), last in range, the counts of the range's last 7 days (the chart has them all). @param {any[]} groups @param {{ from: string, to: string }} range @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const errorTable = (groups, range, tz) => ({
  columns: ["Code", "Kind", "Owner", "Retry", "Count", "First seen", "Last", "Last 7 days"],
  rows: groups.map((g) => ({
    key: `${g.code}|${g.owner}|${g.retry}|${g.kind}`,
    cells: [
      { text: g.code ?? "—", cls: "mono" }, g.kind, g.owner ?? "—", g.retry ?? "—", { text: num(g.count), cls: "num" }, whenCell(g.first_seen, tz), whenCell(g.last_at, tz),
      { text: dayRange(range.from, range.to).slice(-7).map((d) => g.by_day[d] ?? 0).join(" · "), cls: "mono" },
    ],
  })),
  empty: "No error, refusal or auth event in this range.",
});

/** The trend: events per day for the six largest groups. @param {any[]} groups @param {{ from: string, to: string }} range */
export function trendSeries(groups, range) {
  const labels = dayRange(range.from, range.to);
  return { labels, series: groups.slice(0, TOP).map((g) => ({ name: `${g.code ?? "—"} (${g.owner ?? "—"})`, values: labels.map((d) => g.by_day[d] ?? 0) })) };
}

/** The latest samples of a group. @param {any[]} samples @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const sampleTable = (samples, tz) => ({
  columns: ["At", "Conversation", "Request", "Message"],
  rows: samples.map((s, i) => ({
    key: `${s.at}|${i}`,
    href: s.conversation_id ? link("conversations", s.conversation_id) : undefined,
    cells: [whenCell(s.at, tz), s.conversation_id ?? "—", s.request_id ?? "—", s.message ?? "—"],
  })),
  empty: "No sample.",
});

/** The page body for one answer (exported for the XSS test). @param {any} d @param {string} tz */
export function view(d, tz) {
  const { labels, series } = trendSeries(d.groups, d.range);
  return html`${d.groups.length ? html`<ul class="legend">${series.map((x, i) => html`<li><span class=${`key s${i}`}></span>${x.name}</li>`)}</ul>
      ${figure(stackedBar({ title: "Events per day (six largest groups)", labels, series }))}` : null}
    ${table(errorTable(d.groups, d.range, tz))}
    <h2>Samples</h2>
    ${d.groups.map((/** @type {any} */ g) => html`<details class="request">
      <summary><span class="mono" dir="auto">${g.code ?? "—"}</span><span>${`${g.kind} · owner ${g.owner ?? "—"} · ${num(g.count)} in range · last ${when(g.last_at, tz)}`}</span></summary>
      <div class="inner">${table(sampleTable(g.samples, tz))}</div>
    </details>`)}`;
}

/** @param {import("../app.js").PageProps} p */
export function Errors({ state, tz }) {
  const range = ["1d", "7d", "30d"].includes(state.range ?? "") ? /** @type {string} */ (state.range) : "7d";
  return html`<h1>Errors</h1>
    <nav class="seg" aria-label="Range">${RANGES.map(([k, label]) => html`<a href=${link("errors", null, { range: k })} aria-current=${k === range ? "true" : undefined}>${label}</a>`)}</nav>
    <p class="muted">Owner says whose fault: provider (upstream), client (a refused request), commons. First seen is the code's first event ever; a code first seen this week also waits in the Inbox.</p>
    <${Load} load=${() => get("errors", { range, tz })} poll view=${(/** @type {any} */ d) => view(d, tz)} />`;
}
