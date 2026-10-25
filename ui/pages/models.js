// @ts-check
// Models & routing (§7.1): which model serves what? The catalog with tiers and prices, aliases, conversation bindings, latency and error rate
// per model and provider with native vs translated, compare groups side by side; action: compare a recorded request (spending).
import { html, Load, table, figure, empty, whenCell } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { money, ms, num, pct, when } from "../lib/format.js";
import { bar } from "../lib/chart.js";
import { requestView } from "./conversation.js";
import { Act } from "./memory.js";

const RANGES = [["1d", "Today"], ["7d", "7 days"], ["30d", "30 days"]];
const cellNum = (/** @type {string} */ text) => ({ text, cls: "num" });
/** @param {number | null | undefined} p */
const perM = (p) => (p === null || p === undefined ? "—" : `$${p}`);

/** The catalog: one row per model, with the aliases that name it. @param {any[]} catalog @param {Record<string, { model?: string, pick?: string }>} aliases @returns {import("../lib/view.js").TableModel} */
export const catalogTable = (catalog, aliases) => ({
  columns: ["Model", "Provider", "Kind", "Tier", "In / M", "Out / M", "Cache read / M", "Cache write / M", "Aliases"],
  rows: catalog.map((m) => ({
    key: m.name,
    cells: [
      m.name, m.provider, m.kind ?? "—", m.tier, cellNum(perM(m.price?.in)), cellNum(perM(m.price?.out)), cellNum(perM(m.price?.cache_read)), cellNum(perM(m.price?.cache_write)),
      Object.entries(aliases).filter(([, a]) => a.model === m.name).map(([n]) => n).join(", ") || "—",
    ],
  })),
  empty: "No model in commons.yaml.",
});

/** Aliases: a name for a model, or for the tier's pick. @param {Record<string, { model?: string, pick?: string }>} aliases @returns {import("../lib/view.js").TableModel} */
export const aliasTable = (aliases) => ({
  columns: ["Alias", "Resolves to"],
  rows: Object.entries(aliases).map(([name, a]) => ({ key: name, cells: [name, a.model ?? `the ${a.pick} tier's pick`] })),
  empty: "No alias in commons.yaml.",
});

/**
 * Conversations bound to a model, with when the binding lapses (a day after its last use; each use slides it) or that it has.
 * @param {any[]} bindings @param {string} tz @param {number} [now] @returns {import("../lib/view.js").TableModel}
 */
export const bindingTable = (bindings, tz, now = Date.now()) => ({
  columns: ["Conversation", "Bound model", "Bound at", "Expires"],
  rows: bindings.map((b) => {
    const expired = Date.parse(b.expires_at) <= now;
    return { key: b.conversation_id, href: link("conversations", b.conversation_id), cls: expired ? "muted" : undefined, cells: [b.conversation_id, b.bound_model, whenCell(b.bound_at, tz), expired ? `expired ${when(b.expires_at, tz)}` : whenCell(b.expires_at, tz)] };
  }),
  empty: "No conversation is bound to a model yet. A request naming an alias that picks a tier binds its conversation to the pick for a day.",
});

/** Fallbacks in the range per model moved off, with the last reason (rate_limited, unavailable, unreachable, cooldown). @param {any[]} fallbacks @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const fallbackTable = (fallbacks, tz) => ({
  columns: ["Model", "Fallbacks", "Last reason", "Last at"],
  rows: fallbacks.map((f) => ({ key: f.model, cells: [f.model, cellNum(num(f.count)), f.lastReason, whenCell(f.lastAt, tz)] })),
  empty: "No fallback in this range. A tier alias (pick:) whose model answers 429, 5xx or no connection before its first byte tries one other model of the tier once.",
});

/** Latency and errors per model and provider, native vs translated. @param {any[]} stats @returns {import("../lib/view.js").TableModel} */
export const statsTable = (stats) => ({
  columns: ["Model", "Provider", "Requests", "Errors", "Error rate", "Switches", "Native", "Translated", "TTFB p50", "TTFB p95", "Duration p95"],
  rows: stats.map((s) => ({
    key: `${s.model}|${s.provider}`,
    cls: s.errors ? "warn" : undefined,
    cells: [
      s.model, s.provider, cellNum(num(s.requests)), cellNum(num(s.errors)), cellNum(pct(s.error_rate)), cellNum(num(s.switches)), cellNum(num(s.native)), cellNum(num(s.translated)),
      cellNum(ms(s.ttfb_ms_p50)), cellNum(ms(s.ttfb_ms_p95)), cellNum(ms(s.duration_ms_p95)),
    ],
  })),
  empty: "No client request in this range. Requests from Claude Code and the chat UIs fill this table.",
});

/** Compare groups, newest first. @param {any[]} groups @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const groupTable = (groups, tz) => ({
  columns: ["Compare group", "Answers", "First"],
  rows: groups.map((g) => ({ key: g.id, href: link("models", g.id), cells: [g.id, cellNum(num(g.requests)), whenCell(g.first_at, tz)] })),
  empty: "No compare yet. Compare below (or on a request in a conversation) sends one recorded request to several models.",
});

/** A compare group side by side: one column per answer, one row per figure. @param {any[]} requests @returns {import("../lib/view.js").TableModel} */
export function compareTable(requests) {
  /** @param {string} label @param {(r: any) => string} f */
  const row = (label, f) => ({ key: label, cells: [label, ...requests.map(f)] });
  return {
    columns: ["", ...requests.map((r) => r.requested_model ?? r.served_model ?? r.id)],
    rows: [
      row("Served by", (r) => `${r.served_model ?? "—"} (${r.served_provider ?? "—"})`),
      row("Outcome", (r) => (r.hidden ? "hidden until its verdict" : r.ok ? "ok" : (r.error?.code ?? "failed"))),
      row("Usage in / out", (r) => `${num(r.usage_input)} / ${num(r.usage_output)}`),
      row("Cache read / write", (r) => `${num(r.cache_read)} / ${num(r.cache_write)}`),
      row("Cost", (r) => (r.hidden ? "hidden" : r.cost === null || r.cost === undefined ? `unknown (${(r.cost_unknown_reason ?? "no reason").replaceAll("_", " ")})` : money(r.cost))),
      row("Upstream TTFB", (r) => ms(r.first_byte_ms)),
      row("Duration", (r) => ms(r.duration_ms)),
      row("Stop reason", (r) => r.stop_reason ?? "—"),
      row("Request", (r) => r.id),
    ],
  };
}

/** The models page body for one answer (exported for the XSS test). @param {any} d @param {string} tz */
export function view(d, tz) {
  const latency = bar({ title: "Duration p95 per model and provider", labels: d.stats.map((/** @type {any} */ s) => `${s.model} · ${s.provider}`), series: [{ name: "duration p95", values: d.stats.map((/** @type {any} */ s) => s.duration_ms_p95) }], format: ms });
  return html`<h2>Catalog</h2>
    ${table(catalogTable(d.catalog, d.aliases))}
    <h2>Aliases</h2>
    ${table(aliasTable(d.aliases))}
    <h2>Latency and errors</h2>
    <p class="muted">${`Client requests ${d.range.from} to ${d.range.to}: TTFB counts streamed, successful requests; a switch is a request the router moved off its first model.`}</p>
    ${table(statsTable(d.stats))}
    ${d.stats.length ? figure(latency) : null}
    <h2>Fallbacks</h2>
    ${table(fallbackTable(d.fallbacks, tz))}
    <h2>Bindings</h2>
    ${table(bindingTable(d.bindings, tz))}
    <h2>Compare groups</h2>
    ${table(groupTable(d.compare_groups, tz))}`;
}

/** One compare group: the figures side by side, then each answer with its bodies on demand (exported for the XSS test). @param {any} g @param {string} tz */
export function groupView(g, tz) {
  return html`<p><a href=${link("models")}>← Models & routing</a></p>
    <h1>${`Compare group ${g.id}`}</h1>
    ${table(compareTable(g.requests))}
    <h2>Flags on this group</h2>
    ${table({
      columns: ["Flag", "Label", "Target", "Note", "Status"],
      rows: g.annotations.map((/** @type {any} */ a) => ({ key: a.id, cells: [a.id, a.label, `${a.target_kind} ${a.target_id}`, a.note ?? "—", a.status] })),
      empty: "No flag carries this group. Compare with a flag's id stores the group on that flag, for its eval.",
    })}
    <h2>Answers</h2>
    ${g.requests.length ? g.requests.map((/** @type {any} */ r) => requestView(r, tz)) : empty("No answer recorded.")}`;
}

/** @param {import("../app.js").PageProps} p */
export function Models({ id, state, tz }) {
  if (id !== null) return html`<${Load} load=${() => get(`compare/groups/${encodeURIComponent(id)}`)} view=${(/** @type {any} */ g) => groupView(g, tz)} />`;
  const range = ["1d", "7d", "30d"].includes(state.range ?? "") ? /** @type {string} */ (state.range) : "30d";
  return html`<h1>Models & routing</h1>
    <nav class="seg" aria-label="Range">${RANGES.map(([k, label]) => html`<a href=${link("models", null, { range: k })} aria-current=${k === range ? "true" : undefined}>${label}</a>`)}</nav>
    <h2>Compare a recorded request</h2>
    <p class="muted">Sends one recorded request again to the models you name and keeps the answers as a group to read side by side.</p>
    <${Act} action="compare" id=${null} defaults=${{ request_id: state.request ?? "" }} onDone=${() => {}} />
    <${Load} load=${() => get("models", { range, tz })} poll view=${(/** @type {any} */ d) => view(d, tz)} />`;
}

