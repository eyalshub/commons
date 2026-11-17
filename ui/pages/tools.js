// @ts-check
// Tools (M10.6 §7): what do the tools cost? Tools offered per request and the estimated share of input spent on their definitions;
// per tool name its calls, p95 result size, error rate and oversized results; tools offered but never called; links to the oversized results.
import { html, Load, table, facts } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { num, pct } from "../lib/format.js";

const RANGES = [["1d", "Today"], ["7d", "7 days"], ["30d", "30 days"]];

/** One row per tool name, by calls. @param {any[]} perTool @returns {import("../lib/view.js").TableModel} */
export const perToolTable = (perTool) => ({
  columns: ["Tool", "Calls", "Result p95 (chars)", "Error rate", "Oversized"],
  rows: perTool.map((t) => ({
    key: t.name,
    cls: t.oversized ? "warn" : undefined,
    cells: [{ text: t.name, cls: "mono" }, { text: num(t.calls), cls: "num" }, { text: num(t.result_chars_p95), cls: "num" }, { text: pct(t.error_rate), cls: "num" }, { text: num(t.oversized), cls: "num" }],
  })),
  empty: "No tool call in this range.",
});

/** Each result over measure.tool_result_warn_chars, linked to its conversation. @param {any[]} oversized @returns {import("../lib/view.js").TableModel} */
export const oversizedTable = (oversized) => ({
  columns: ["Conversation", "Request", "Tool", "Chars"],
  rows: oversized.map((o) => ({
    key: `${o.request_id}|${o.name}|${o.chars}`,
    href: link("conversations", o.conversation_id),
    cells: [o.conversation_id, { text: o.request_id, cls: "mono" }, { text: o.name, cls: "mono" }, { text: num(o.chars), cls: "num" }],
  })),
  empty: "No oversized tool result in this range.",
});

/** The page body for one answer of GET tools (pure; exported for the tests). @param {any} d @param {string} _tz */
export function toolsView(d, _tz) {
  return html`${facts([
      ["Tools offered per request (mean)", num(d.offered_mean)],
      ["Input spent on tool definitions", d.def_share === null ? "—" : `≈ ${pct(d.def_share)}`],
    ])}
    <h2>Per tool</h2>
    ${table(perToolTable(d.per_tool))}
    <h2>Offered, never called</h2>
    ${d.unused.length ? html`<ul class="mono">${d.unused.map((/** @type {string} */ n) => html`<li key=${n} dir="auto">${n}</li>`)}</ul>` : html`<p class="empty">Every offered tool was called at least once.</p>`}
    <h2>Oversized results</h2>
    ${table(oversizedTable(d.oversized))}`;
}

/** @param {import("../app.js").PageProps} p */
export function Tools({ state, tz }) {
  const range = ["1d", "7d", "30d"].includes(state.range ?? "") ? /** @type {string} */ (state.range) : "7d";
  return html`<h1>Tools</h1>
    <nav class="seg" aria-label="Range">${RANGES.map(([k, label]) => html`<a href=${link("tools", null, { range: k })} aria-current=${k === range ? "true" : undefined}>${label}</a>`)}</nav>
    <p class="muted">The definitions' share is an estimate (4 bytes per token). Error rate is from the result's error flag; for OpenAI rows it is read from the result text.</p>
    <${Load} load=${() => get("tools", { range, tz })} poll view=${(/** @type {any} */ d) => toolsView(d, tz)} />`;
}
