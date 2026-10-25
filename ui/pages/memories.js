// @ts-check
// Memory (§7.1): what does it know? Filters in the URL (project / global / _unassigned, state, kind, source, text), cursor pages, a row opens the detail;
// the preview search ("what would be injected for this text in project P", §9.4, a spending call) and Add.
import { html, table, whenCell, Load, ErrorBox } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { num } from "../lib/format.js";
import { Act, confirmText, Dialog, estimateView, onEscape, projectText, score } from "./memory.js";

const PAGE = 50;
const PASS = ["project", "state", "kind", "source", "q", "cursor"];

/** The URL's filters as the API query; scope global or _unassigned replaces a project (the API takes one of the three). @param {Record<string, string>} state */
export function memoryQuery(state) {
  /** @type {Record<string, string | number>} */
  const q = {};
  for (const k of PASS) if (state[k]) q[k] = state[k];
  if (state.scope === "global" || state.scope === "unassigned") {
    delete q.project;
    q[state.scope] = 1;
  }
  q.limit = PAGE;
  return q;
}

/** @param {any} m */
const stateText = (m) => (m.state === "scheduled" ? `scheduled (from ${m.valid_from})` : m.state);

/** @param {any[]} items @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const memoryTable = (items, tz) => ({
  columns: ["Memory", "Content", "Kind", "Project", "State", "Confidence", "Source", "Updated"],
  rows: items.map((m) => ({
    key: m.id,
    href: link("memories", m.id),
    cells: [m.title, { text: m.content, cls: "clip", title: m.content }, m.kind, projectText(m.project), stateText(m), { text: num(m.confidence), cls: "num" }, m.source ?? "unknown (before M6)", whenCell(m.updated_at, tz)],
  })),
  empty: "No memory matches. Reflection over quiet conversations, commons memory add and Add below fill this list; clear the filters to see them all.",
});

/** The preview's hits in rank order, then the candidates below the floor. @param {any[]} items @returns {import("../lib/view.js").TableModel} */
export const previewTable = (items) => ({
  columns: ["Rank", "Memory", "Project", "Score", "Cosine", "Keyword", "Outcome"],
  rows: items.map((h, i) => ({
    key: h.id,
    href: link("memories", h.id),
    cls: h.injected ? undefined : "muted",
    cells: [
      { text: String(i + 1), cls: "num" }, h.state === "scheduled" ? `${h.title} (from ${h.valid_from})` : h.title, projectText(h.project),
      { text: score(h.score), cls: "num" }, { text: score(h.cosine), cls: "num" }, { text: num(h.keyword ?? null), cls: "num" }, h.injected ? "injected" : "below the floor",
    ],
  })),
  empty: "Nothing would be injected: no memory of this project or global matched this text.",
});

/** The list and its pager, exported for the XSS test. @param {any} page @param {Record<string, string>} state @param {string} tz */
export function listView(page, state, tz) {
  const { cursor, ...filters } = state;
  return html`${table(memoryTable(page.items, tz))}
    <nav class="pager" aria-label="Pages">
      ${cursor ? html`<a href=${link("memories", null, filters)}>First page</a>` : null}
      ${page.next ? html`<a href=${link("memories", null, { ...filters, cursor: page.next })}>Next page</a>` : null}
    </nav>`;
}

/**
 * Preview search: the text and project, then what it will cost and Yes / Cancel, then the hits; a refusal (spend cap, the 300 ms budget) as the server wrote it.
 * Its confirmation shows the server's estimate (`GET estimate`, action preview); Yes stays off while it is missing or says refused.
 * @typedef {{ q: string, project: string, step: string, items: any[] | null, error: Error | null, busy: boolean, est: any, estError: Error | null }} PreviewState
 */
export class Preview extends Dialog {
  /** @param {{ project?: string }} props */
  constructor(props) {
    super(props);
    /** @type {PreviewState} */
    this.state = { q: "", project: props.project ?? "", step: "form", items: null, error: null, busy: false, est: null, estError: null };
    /** @param {SubmitEvent} e */
    this.review = (e) => {
      e.preventDefault();
      const f = new FormData(/** @type {HTMLFormElement} */ (e.currentTarget));
      const q = String(f.get("q") ?? "");
      const project = String(f.get("project") ?? "").trim();
      this.setState({ q, project, step: "confirm", error: null, est: null, estError: null });
      get("estimate", { action: "preview", body: JSON.stringify({ q, ...(project ? { project } : {}) }) }).then((est) => this.setState({ est }), (err) => this.setState({ estError: err }));
    };
    this.cancel = () => this.setState({ step: "form", error: null, busy: false });
    this.escape = onEscape(this.cancel);
    this.run = async () => {
      this.setState({ busy: true, error: null });
      try {
        const out = await get("memories/preview", { q: this.state.q, project: this.state.project });
        this.setState({ step: "done", items: out.items, busy: false });
      } catch (err) {
        this.setState({ error: /** @type {Error} */ (err), busy: false });
      }
    };
  }
  render() {
    return html`<div class="act" ref=${this.setBox} onKeyDown=${this.escape}>${this.step()}</div>`;
  }
  step() {
    const { q, project, step, items, error, busy, est, estError } = this.state;
    const form = html`<form class="filters row" onSubmit=${this.review} aria-label="Preview search">
      <label>Text<input name="q" value=${q} required maxLength=${2000} size=${50} /></label>
      <label>Project (blank: global only)<input name="project" value=${project} /></label>
      <button type="submit">Preview…</button></form>`;
    if (step === "form") return form;
    if (step === "confirm")
      return html`<div class="action" role="group" aria-label="Preview search: confirm"><p dir="auto">${confirmText("preview", { input: { q, project } })}</p>
        ${estimateView(est, estError)}
        <${ErrorBox} error=${error} />
        <button type="button" onClick=${this.run} disabled=${busy || !est || !!est.refusal}>${busy ? "Searching…" : "Yes, search"}</button> <button type="button" onClick=${this.cancel}>Cancel</button></div>`;
    return html`${form}<${ErrorBox} error=${error} /><p class="muted" dir="auto">${`For "${q}" in ${project ? `project ${project}` : "global memories only"}:`}</p>${table(previewTable(items ?? []))}`;
  }
}

/** Applies the form's filters: a new hash, from the first page. @param {SubmitEvent} e */
function apply(e) {
  e.preventDefault();
  /** @type {Record<string, string>} */
  const state = {};
  for (const [k, v] of new FormData(/** @type {HTMLFormElement} */ (e.currentTarget))) if (typeof v === "string" && v.trim()) state[k] = v.trim();
  location.hash = link("memories", null, state);
}

/** @param {string} name @param {string} label @param {Record<string, string>} state @param {[string, string][]} options */
const select = (name, label, state, options) => html`<label>${label}<select name=${name} value=${state[name] ?? ""}>
  <option value="">any</option>${options.map(([v, t]) => html`<option value=${v}>${t}</option>`)}
</select></label>`;
/** @param {string[]} xs @returns {[string, string][]} */
const same = (xs) => xs.map((x) => [x, x]);

/** @param {import("../app.js").PageProps} p */
export function Memories({ state, tz }) {
  return html`<h1>Memory</h1>
    <form class="filters row" onSubmit=${apply} role="search">
      <label>Text in title or content (/)<input name="q" type="search" value=${state.q ?? ""} data-search="" /></label>
      ${select("scope", "Scope", state, [["global", "global only"], ["unassigned", "_unassigned only"]])}
      <label>Project<input name="project" value=${state.project ?? ""} /></label>
      ${select("state", "State", state, same(["active", "scheduled", "superseded"]))}
      ${select("kind", "Kind", state, same(["fact", "preference", "procedure", "contact"]))}
      ${select("source", "Source", state, same(["cli", "dashboard", "correction", "reflection", "maintenance"]))}
      <button type="submit">Apply</button> <a href=${link("memories")}>Clear</a>
    </form>
    <${Load} load=${() => get("memories", memoryQuery(state))} poll=${!state.cursor} view=${(/** @type {any} */ page) => listView(page, state, tz)} />
    <h2>Preview search</h2>
    <p class="muted">What the request path would inject for a text in a project, through the same search, and what fell below the floor.</p>
    <${Preview} project=${state.scope ? "" : state.project ?? ""} />
    <h2>Add a memory</h2>
    <${Act} action="add" id=${null} project=${state.scope ? "" : state.project ?? ""} onDone=${(/** @type {any} */ r) => { if (r?.memoryId) location.hash = link("memories", r.memoryId); }} />`;
}
