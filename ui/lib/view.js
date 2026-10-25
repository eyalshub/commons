// @ts-check
// Shared view pieces: the htm binding, tables with keyboard rows, the data loader with polling, empty and error states.
// Recorded text goes in as text children only (§10.4).
import { Component, h } from "../vendor/preact.module.js";
import htm from "../vendor/htm.module.js";
import { when } from "./format.js";

/** @type {(strings: TemplateStringsArray, ...values: any[]) => any} */
export const html = htm.bind(h);

/** @typedef {string | number | null | undefined | { text: string | number, href?: string, cls?: string, title?: string }} Cell */
/** @typedef {{ key: string, href?: string, cls?: string, cells: Cell[] }} Row */
/** @typedef {{ columns: string[], rows: Row[], empty?: string }} TableModel */

/** @param {Cell} c @param {string | undefined} rowHref @param {boolean} first */
function cell(c, rowHref, first) {
  const o = c !== null && typeof c === "object" ? c : { text: c ?? "—" };
  const href = o.href ?? (first ? rowHref : undefined);
  // the first cell of a row with a detail holds its link, the j/k target (data-row)
  const body = href ? html`<a href=${href} data-row=${first && rowHref ? "" : undefined}>${String(o.text)}</a>` : String(o.text);
  return html`<td dir="auto" class=${o.cls} title=${o.title}>${body}</td>`;
}

/** A table from a model; rows with an `href` open their detail on click, Enter or j/k then Enter. @param {TableModel} m */
export function table(m) {
  if (!m.rows.length) return empty(m.empty ?? "Nothing here yet.");
  return html`<div class="table-wrap"><table class="list">
    <thead><tr>${m.columns.map((c, i) => html`<th scope="col" class=${isNum(m.rows[0]?.cells[i]) ? "num" : undefined}>${c}</th>`)}</tr></thead>
    <tbody>${m.rows.map(
      (r) => html`<tr key=${r.key} class=${r.cls} onClick=${r.href ? (/** @type {MouseEvent} */ e) => openRow(e, /** @type {string} */ (r.href)) : undefined}>${r.cells.map((c, i) => cell(c, r.href, i === 0))}</tr>`,
    )}</tbody>
  </table></div>`;
}

/** A numeric column (by its first row), so its header aligns with its numbers. @param {Cell} c */
const isNum = (c) => c !== null && typeof c === "object" && !!c.cls?.split(" ").includes("num");

/** A click on a row (not on a link or a control in it) opens the row's detail. @param {MouseEvent} e @param {string} href */
function openRow(e, href) {
  const target = /** @type {Element | null} */ (e.target);
  if (target?.closest("a, button, input, select, summary")) return;
  location.hash = href;
}

/** A timestamp cell in the browser's zone, kept on one line. @param {string | null | undefined} iso @param {string} tz */
export const whenCell = (iso, tz) => ({ text: when(iso, tz), cls: "when" });

/** An empty state: says what fills it (§7.2). @param {string} text */
export const empty = (text) => html`<p class="empty">${text}</p>`;

/** @param {{ error: Error | null }} p */
export const ErrorBox = ({ error }) => (error ? html`<p class="error" role="alert">${error.message}</p>` : null);

/** A label/value list (detail facts). @param {[string, any][]} pairs */
export const facts = (pairs) => html`<dl class="facts">${pairs.map(([k, v]) => html`<div><dt>${k}</dt><dd dir="auto">${v ?? "—"}</dd></div>`)}</dl>`;

/** A chart with its text table one click behind it. @param {{ svg: any, table: any }} c */
export const figure = (c) => html`<figure class="figure">${c.svg}<details><summary>Table</summary>${c.table}</details></figure>`;

export const POLL_MS = 10_000; // §7.2 polling: at most every 10 s, only while the page is visible

/**
 * @typedef {{ load: () => Promise<any>, view: (data: any, reload: () => void) => any, poll?: boolean, empty?: string }} LoadProps
 * @extends {Component<LoadProps, { data: any, error: Error | null, loading: boolean }>}
 */
export class Load extends Component {
  /** @param {LoadProps} props */
  constructor(props) {
    super(props);
    this.state = { data: undefined, error: null, loading: true };
    this.busy = false;
    /** @type {ReturnType<typeof setInterval> | undefined} */
    this.timer = undefined;
    this.reload = () => void this.run();
    this.onVisible = () => {
      if (document.visibilityState === "visible") this.reload();
    };
  }

  async run() {
    if (this.busy) return; // a slow answer is never asked twice at once
    this.busy = true;
    try {
      this.setState({ data: await this.props.load(), error: null, loading: false });
    } catch (e) {
      this.setState({ error: /** @type {Error} */ (e), loading: false });
    } finally {
      this.busy = false;
    }
  }

  componentDidMount() {
    this.reload();
    if (!this.props.poll) return;
    this.timer = setInterval(() => document.visibilityState === "visible" && this.reload(), POLL_MS);
    document.addEventListener("visibilitychange", this.onVisible);
  }

  componentWillUnmount() {
    clearInterval(this.timer);
    document.removeEventListener("visibilitychange", this.onVisible);
  }

  render() {
    const { data, error, loading } = this.state;
    if (loading && data === undefined) return html`<p class="loading" role="status">Loading…</p>`;
    // a failed refresh keeps the last answer on screen, with the error above it
    return html`<${ErrorBox} error=${error} />${data === undefined ? null : this.props.view(data, this.reload)}`;
  }
}
