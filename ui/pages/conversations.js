// @ts-check
// Conversations (§7.1): what happened? Filters in the URL, cursor pages, a row opens the detail.
import { html, Load, table, whenCell } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { localMidnight, num, spendText } from "../lib/format.js";

const PAGE = 50;
const PASS = ["client", "profile", "project", "model", "has_error", "has_flag", "min_cost", "q", "cursor"];

/** The next date. @param {string} date */
const nextDay = (date) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * The URL's filters as the API query: `from`/`to` are local dates in the browser's zone, sent as the instants that bound them (`to` included).
 * @param {Record<string, string>} state @param {string} tz
 */
export function toQuery(state, tz) {
  /** @type {Record<string, string | number>} */
  const q = {};
  for (const k of PASS) if (state[k]) q[k] = state[k];
  if (state.from) q.from = localMidnight(state.from, tz);
  if (state.to) q.to = localMidnight(nextDay(state.to), tz);
  q.limit = PAGE;
  return q;
}

/** @param {any[]} items @param {string} tz @returns {import("../lib/view.js").TableModel} */
export function conversationTable(items, tz) {
  const n = (/** @type {number} */ v) => ({ text: num(v), cls: "num" });
  return {
    columns: ["Conversation", "Client", "Profile", "Project", "Bound model", "First", "Last", "Turns", "Requests", "Cost", "Errors", "Flags"],
    rows: items.map((c) => ({
      key: c.id,
      href: link("conversations", c.id),
      cls: c.errors ? "has-error" : undefined,
      cells: [
        c.side ? `${c.id} (side calls)` : c.id, c.client, c.profile ?? "agent",
        c.project ? `${c.project}${c.project_source ? ` (${c.project_source})` : ""}` : "—",
        c.bound_model ?? "—", whenCell(c.first_at, tz), whenCell(c.last_at, tz), n(c.turns), n(c.requests),
        { text: spendText(c.cost, c.cost_unknown_rows), cls: "num" }, { text: num(c.errors), cls: c.errors ? "num bad" : "num" }, n(c.flags),
      ],
    })),
    empty: "No conversation matches. Requests through Commons (Claude Code, LibreChat, Open WebUI) create conversations; clear the filters to see them all.",
  };
}

/** Applies the form's filters: a new hash, from the first page. @param {SubmitEvent} e */
function apply(e) {
  e.preventDefault();
  const form = /** @type {HTMLFormElement} */ (e.currentTarget);
  /** @type {Record<string, string>} */
  const state = {};
  for (const [k, v] of new FormData(form)) if (typeof v === "string" && v.trim()) state[k] = v.trim();
  location.hash = link("conversations", null, state);
}

/** @param {string} name @param {string} label @param {Record<string, string>} state @param {Record<string, any>} [attrs] */
const field = (name, label, state, attrs = {}) => html`<label>${label}<input name=${name} value=${state[name] ?? ""} ...${attrs} /></label>`;
/** @param {string} name @param {string} label @param {Record<string, string>} state */
const yesNo = (name, label, state) => html`<label>${label}<select name=${name} value=${state[name] ?? ""}>
  <option value="">any</option><option value="1">yes</option><option value="0">no</option>
</select></label>`;

/** @param {import("../app.js").PageProps} p */
export function Conversations({ state, tz }) {
  const { cursor, ...filters } = state;
  return html`<h1>Conversations</h1>
    <form class="filters row" onSubmit=${apply} role="search">
      ${field("q", "Text in prompts (/)", state, { type: "search", "data-search": "" })}
      ${field("client", "Client", state)} ${field("profile", "Profile", state)} ${field("project", "Project", state)} ${field("model", "Served model", state)}
      ${field("from", "From", state, { type: "date" })} ${field("to", "To", state, { type: "date" })}
      ${yesNo("has_error", "Has error", state)} ${yesNo("has_flag", "Has flag", state)}
      ${field("min_cost", "Min cost ($)", state, { type: "number", min: "0", step: "any" })}
      <button type="submit">Apply</button> <a href=${link("conversations")}>Clear</a>
    </form>
    <${Load}
      load=${() => get("conversations", toQuery(state, tz))}
      poll=${!cursor}
      view=${(/** @type {any} */ page) => html`${table(conversationTable(page.items, tz))}
        <nav class="pager" aria-label="Pages">
          ${cursor ? html`<a href=${link("conversations", null, filters)}>First page</a>` : null}
          ${page.next ? html`<a href=${link("conversations", null, { ...filters, cursor: page.next })}>Next page</a>` : null}
        </nav>`}
    />`;
}

