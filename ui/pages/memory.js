// @ts-check
// Memory detail (§7.1): from where, to where? The value, its superseded and scheduled chain, the audit timeline with a before/after diff and source,
// the save decisions, the source conversation, the turns it was injected into and the retrievals where it fell below the floor; and every memory action
// (§9.3), each saying what will happen and what it may cost before it asks (§7.2).
import { Component } from "../vendor/preact.module.js";
import { html, table, facts, empty, ErrorBox, Load, whenCell } from "../lib/view.js";
import { get, post } from "../lib/api.js";
import { link } from "../lib/url.js";
import { money, ms, num, when } from "../lib/format.js";
import { jsonView } from "../lib/json-view.js";

/** A memory's project as read: null is global, `_unassigned` waits for one. @param {string | null | undefined} p */
export const projectText = (p) => (p === null || p === undefined ? "global" : p === "_unassigned" ? "_unassigned (no project yet)" : p);
/** A score to three decimals. @param {number | null | undefined} x */
export const score = (x) => (x === null || x === undefined ? "—" : x.toFixed(3));

/** @param {string} key @param {any} v */
function shown(key, v) {
  if (key === "embedding") return v === null || v === undefined ? "none" : Array.isArray(v) ? `vector of ${v.length} numbers` : String(v);
  if (key === "project" && v === null) return "global";
  if (v === null || v === undefined) return "—";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/**
 * The fields an audit row changed, in row order: an insert (no before) shows every field, a remove (no after) every field gone; the vector is summarised.
 * @param {Record<string, any> | null} before @param {Record<string, any> | null} after @returns {{ field: string, before: string, after: string }[]}
 */
export function auditDiff(before, after) {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  return keys.flatMap((k) => {
    const b = before?.[k];
    const a = after?.[k];
    if (before && after && JSON.stringify(b) === JSON.stringify(a)) return [];
    const changed = k === "embedding" && Array.isArray(a) && Array.isArray(b) ? " (changed)" : "";
    return [{ field: k, before: before ? shown(k, b) : "—", after: after ? `${shown(k, a)}${changed}` : "—" }];
  });
}

/** The rows linked to this memory: its live value, its older (superseded) and scheduled values. @param {any[]} chain @param {any} memory @param {string} tz @returns {import("../lib/view.js").TableModel} */
export function chainTable(chain, memory, tz) {
  const relation = (/** @type {any} */ r) =>
    r.id === memory.superseded_by ? "live value" : r.state === "scheduled" ? `scheduled from ${r.valid_from}` : r.state === "superseded" ? "older value (superseded)" : r.state;
  return {
    columns: ["Memory", "Relation", "Title", "Content", "Valid from", "Updated"],
    rows: chain.filter((r) => r.id !== memory.id).map((r) => ({ key: r.id, href: link("memories", r.id), cells: [r.id, relation(r), r.title, r.content, r.valid_from, whenCell(r.updated_at, tz)] })),
    empty: "No other value: a correction or a conflicting save keeps the old value here as a superseded row, and a value dated in the future waits here as scheduled.",
  };
}

/** The save decisions that touched this memory (§9.1). @param {any[]} decisions @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const decisionTable = (decisions, tz) => ({
  columns: ["At", "Source", "Outcome", "Relationship", "Judge", "Judge time", "Candidates", "Reflection run", "Error"],
  rows: decisions.map((d) => ({
    key: d.id,
    cls: d.error_code ? "warn" : undefined,
    cells: [whenCell(d.at, tz), d.source, d.outcome, d.relationship, d.judge, { text: ms(d.judge_ms), cls: "num" }, { text: num(d.candidates), cls: "num" }, d.reflection_run_id ?? "—", d.error_code ?? "—"],
  })),
  empty: "No save decision: memories saved before M6, or rows written by a move, delete or restore only, have none. Each save from reflection, the CLI or this page records one.",
});

/** Retrievals of this memory: the requests it was injected into, or where it was a candidate below the floor. @param {any[]} items @param {string} tz @param {string} emptyText @returns {import("../lib/view.js").TableModel} */
export const retrievalTable = (items, tz, emptyText) => ({
  columns: ["At", "Conversation", "Turn", "Request", "Rank", "Score", "Cosine", "Keyword"],
  rows: items.map((i) => ({
    key: `${i.request_id}|${i.rank}`,
    href: link("conversations", i.conversation_id),
    cells: [whenCell(i.at, tz), i.conversation_id, i.turn_id ?? "—", i.request_id, { text: num(i.rank), cls: "num" }, { text: score(i.score), cls: "num" }, { text: score(i.cosine), cls: "num" }, { text: num(i.keyword), cls: "num" }],
  })),
  empty: emptyText,
});

/** The actions a memory in this state allows (the store refuses the others). @param {{ memory: any, deleted: boolean, audit: any[] }} d @returns {string[]} */
export function actionsFor(d) {
  if (!d.memory) return d.deleted && d.audit[d.audit.length - 1]?.action === "remove" ? ["undelete", "flag"] : ["flag"];
  if (d.memory.state === "active") return ["correct", "move", "delete", "flag"];
  if (d.memory.state === "superseded") return ["restore", "delete", "flag"];
  return ["delete", "flag"];
}

const LABELS = /** @type {Record<string, string>} */ ({ add: "Add", correct: "Correct", move: "Move", delete: "Delete", restore: "Restore this value", undelete: "Undelete", flag: "Flag" });

/** The actions that may call a model: their confirmation shows `GET estimate` (D5, §10.7). */
export const SPENDING = new Set(["add", "correct", "preview"]);

/**
 * The server's estimate as one sentence: the total (unknown, never $0, when a call has no price) or the refusal the action would get,
 * each call with its tokens and price, and today's dashboard spend against the cap.
 * @param {{ parts: { call: string, model: string, input_tokens: number, output_tokens: number, usd: number | null }[], total_usd: number | null, spent_today: number, cap: number, refusal: string | null }} e
 */
export function estimateText(e) {
  /** @type {Map<string, { p: any, n: number }>} */
  const groups = new Map();
  for (const p of e.parts) {
    const k = JSON.stringify(p);
    const g = groups.get(k);
    if (g) g.n++;
    else groups.set(k, { p, n: 1 });
  }
  const calls = [...groups.values()].map(({ p, n }) => {
    const each = n > 1 ? " each" : "";
    return `${n > 1 ? `${n} × ` : ""}${p.call} on ${p.model} (${num(p.input_tokens)} in${p.output_tokens ? ` / ${num(p.output_tokens)} out` : ""} tokens${each}, ${p.usd === null ? "no price" : `${money(p.usd)}${each}`})`;
  });
  const head = e.refusal
    ? `It will be refused before any call: ${e.refusal}.`
    : e.parts.length ? `Estimated cost: at most ${e.total_usd === null ? "unknown" : money(e.total_usd)} (input at 3 characters a token, the whole output budget).` : "No model call: no embedder or judge is set up, so this costs $0.00.";
  return `${head}${calls.length ? ` Calls: ${calls.join("; ")}.` : ""} Dashboard actions spent ${money(e.spent_today)} today of the ${money(e.cap)} daily cap (dashboard.daily_spend_cap_usd).`;
}
/** @param {any} input */
const target = (input) => (input.global ? "global (every project reads it)" : `project ${input.project}`);

/**
 * What an action will do and what it may cost, before it asks (§7.2).
 * @param {string} action @param {{ memory?: any, chain?: any[], input?: any, id?: string | null }} ctx
 */
export function confirmText(action, ctx) {
  const m = ctx.memory;
  const input = ctx.input ?? {};
  const linked = (ctx.chain ?? []).filter((r) => m && r.superseded_by === m.id).length;
  const values = `${linked} older or scheduled value${linked === 1 ? "" : "s"}`;
  switch (action) {
    case "add":
      return `Saves "${input.title}" as a ${input.kind} in ${target(input)}${input.valid_from ? ` from ${input.valid_from}` : ""}, through the same path as commons memory add (source dashboard): it is compared with that project's memories and the global ones, then created, merged into a similar one, superseding a conflicting one, or scheduled. It calls the embedding model (when memory.embedding is set) and, when a similar memory exists, the judge up to 3 times.`;
    case "correct": {
      const what = input.valid_from
        ? `Corrects this memory from ${input.valid_from}: if that date is after today the new value is scheduled from ${input.valid_from} and this one stays live until then, otherwise it supersedes this value now.`
        : "Supersedes this memory with the corrected value (source correction).";
      return `${what} The old value stays as a superseded row you can restore from this page; kind, project and confidence stay. It calls the embedding model once when memory.embedding is set.`;
    }
    case "move": {
      const to = input.global ? "global" : String(input.project);
      return `Moves this memory from ${m?.project ?? "global"} to ${to}${linked ? `, with its ${values}` : ""}.${input.global ? " A global memory is read by every project: this is how a personal chat memory is promoted (D3)." : ""} No model call. Undo: move it back.`;
    }
    case "delete":
      return `Deletes this memory${linked ? ` and its ${values}` : ""} (${1 + linked} row${linked ? "s" : ""}); search and injection stop seeing ${linked ? "them" : "it"} now. It can be undone: Undelete on this page, or commons memory restore ${m?.id ?? ctx.id}, brings ${linked ? "them" : "it"} back as ${linked ? "they" : "it"} were. No model call.`;
    case "restore":
      return `Swaps this older value back in as the live value of ${m?.superseded_by}; the value live now becomes a superseded row in its place, restorable the same way. No model call.`;
    case "undelete":
      return `Brings back ${ctx.id} and the rows deleted with it, as they were before the delete (source dashboard). No model call.`;
    case "flag":
      return `Adds an open flag "${input.label}" on this memory${input.note ? ` with the note "${input.note}"` : ""}; it waits in the Inbox until it is resolved. No model call.`;
    case "preview":
      return `Runs the request path's search for this text in ${input.project ? `project ${input.project}` : "global memories only"} and shows what would be injected and what fell below the floor; nothing is saved. It calls the embedding model once when memory.embedding is set.`;
  }
  return action;
}

/** @param {any} input */
const where = (input) => (input.global ? { global: true } : { project: input.project });
/** @param {Record<string, any>} o */
const given = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ""));

/**
 * The POST an action sends (§9.3): the page and the Review Focus 5 test both build it here.
 * @param {string} action @param {string | null} id @param {any} input @returns {{ path: string, body: Record<string, any> }}
 */
export function actionRequest(action, id, input) {
  const at = `memories/${encodeURIComponent(String(id))}`;
  switch (action) {
    case "add":
      return { path: "memories", body: given({ kind: input.kind, title: input.title, content: input.content, ...where(input), valid_from: input.valid_from }) };
    case "correct":
      return { path: `${at}/correct`, body: given({ content: input.content, title: input.title, valid_from: input.valid_from }) };
    case "move":
      return { path: `${at}/move`, body: where(input) };
    case "delete":
      return { path: `${at}/delete`, body: {} };
    case "restore":
    case "undelete": // the server dispatches as the CLI does: a row still here is restored, a missing one undeleted
      return { path: `${at}/restore`, body: {} };
    case "flag":
      return { path: "annotations", body: given({ target_kind: "memory", target_id: id, label: input.label, note: input.note }) };
  }
  throw new Error(`no action ${action}`);
}

/** @param {string} name @param {string} label @param {Record<string, any>} [attrs] */
const field = (name, label, attrs = {}) => html`<label>${label}<input name=${name} ...${attrs} /></label>`;
/** @param {string} name @param {string} label @param {string[]} options */
const choice = (name, label, options) => html`<label>${label}<select name=${name}>${options.map((o) => html`<option value=${o}>${o}</option>`)}</select></label>`;
const KINDS = ["fact", "preference", "procedure", "contact"];
/** One line, as reflection stores titles and content: a browser input would drop line breaks silently. @param {string} t */
export const oneLine = (t) => t.trim().replace(/\s*[\r\n]+\s*/g, " ");

/** Escape cancels an open dialog (§7.2 keyboard). @param {() => void} cancel @returns {(e: KeyboardEvent) => void} */
export const onEscape = (cancel) => (e) => {
  if (e.key !== "Escape") return;
  e.preventDefault();
  cancel();
};
/**
 * Keeps the keyboard with a dialog: each step change focuses the step's first control; a dialog that leaves the page (its action no longer
 * offered after the reload) hands the focus to the page instead of the body.
 */
export class Dialog extends Component {
  /** @param {any} props */
  constructor(props) {
    super(props);
    /** @type {HTMLElement | null} */
    this.box = null;
    this.setBox = (/** @type {HTMLElement | null} */ el) => void (this.box = el);
  }
  /** @param {any} _ @param {{ step: string }} prev */
  componentDidUpdate(_, prev) {
    if (prev.step !== /** @type {any} */ (this.state).step) /** @type {HTMLElement | null | undefined} */ (this.box?.querySelector("input, select, button"))?.focus();
  }
  componentWillUnmount() {
    if (this.box?.contains(document.activeElement)) document.getElementById("main")?.focus();
  }
  /** @returns {any} each dialog renders its own steps */
  render() {
    return null;
  }
}

/** The server's estimate for a spending action, or why there is none. @param {any} est @param {Error | null} error */
const estimateView = (est, error) =>
  error ? html`<p class="error" role="alert">${`No estimate: ${error.message}`}</p>`
  : est ? html`<p class=${est.refusal ? "error" : "note"} dir="auto">${estimateText(est)}</p>`
  : html`<p class="loading" role="status">Estimating…</p>`;
export { estimateView };

/**
 * One action: a button, then its form (when it takes input), then what it will do and cost with Yes / Cancel, then the server's answer.
 * A refusal (a 409 naming the live memory, the spend cap) is shown as the server wrote it, and the action can be tried again or cancelled.
 * A spending action (add, correct) shows the server's estimate (`GET estimate`) before Yes, and Yes stays off while it is missing or says refused.
 * @typedef {{ action: string, id: string | null, memory?: any, chain?: any[], project?: string, onDone: (result: any) => void }} ActProps
 * @typedef {{ step: string, input: any, busy: boolean, result: any, error: Error | null, est: any, estError: Error | null }} ActState
 */
export class Act extends Dialog {
  /** @param {ActProps} props */
  constructor(props) {
    super(props);
    /** @type {ActProps} */
    this.props = props;
    /** @type {ActState} */
    this.state = { step: "closed", input: {}, busy: false, result: null, error: null, est: null, estError: null };
    this.open = () => this.setState({ step: ["delete", "restore", "undelete"].includes(this.props.action) ? "confirm" : "form", input: {}, error: null });
    this.close = () => this.setState({ step: "closed", error: null, busy: false });
    this.escape = onEscape(() => (this.state.step === "done" ? this.finish() : this.close()));
    /** @param {SubmitEvent} e */
    this.review = (e) => {
      e.preventDefault();
      /** @type {Record<string, any>} */
      const input = {};
      for (const [k, v] of new FormData(/** @type {HTMLFormElement} */ (e.currentTarget))) if (typeof v === "string") input[k] = k === "global" ? v === "on" : v.trim();
      this.setState({ step: "confirm", input, error: null, est: null, estError: null });
      if (!SPENDING.has(this.props.action)) return;
      get("estimate", { action: this.props.action, body: JSON.stringify(actionRequest(this.props.action, this.props.id, input).body) }).then(
        (est) => this.setState({ est }),
        (err) => this.setState({ estError: err }),
      );
    };
    this.confirm = async () => {
      const { path, body } = actionRequest(this.props.action, this.props.id, this.state.input);
      this.setState({ busy: true, error: null });
      try {
        this.setState({ step: "done", result: await post(path, body), busy: false });
      } catch (err) {
        this.setState({ error: /** @type {Error} */ (err), busy: false });
      }
    };
    this.finish = () => {
      const result = this.state.result;
      this.setState({ step: "closed", result: null });
      this.props.onDone(result);
    };
  }

  fields() {
    const { action, memory, project } = this.props;
    if (action === "add")
      return html`${choice("kind", "Kind", KINDS)} ${field("title", "Title", { required: true, maxLength: 200 })} ${field("content", "Content", { required: true, maxLength: 1000, size: 60 })}
        ${field("project", "Project", { value: project ?? "" })} <label><input type="checkbox" name="global" /> global (every project)</label> ${field("valid_from", "Valid from", { type: "date" })}`;
    if (action === "correct")
      return html`${field("content", /[\r\n]/.test(memory?.content ?? "") ? "Corrected content (its line breaks become spaces)" : "Corrected content", { required: true, maxLength: 1000, size: 60, value: oneLine(memory?.content ?? "") })} ${field("title", "Title (blank keeps it)", { maxLength: 200, placeholder: memory?.title ?? "" })}
        ${field("valid_from", "Valid from (blank: today)", { type: "date" })}`;
    if (action === "move") return html`${field("project", "To project")} <label><input type="checkbox" name="global" /> global (every project)</label>`;
    if (action === "flag") return html`${choice("label", "Label", ["memory_wrong", "memory_should_not_exist", "good_example", "other"])} ${field("note", "Note", { maxLength: 2000, size: 40 })}`;
    return null;
  }

  render() {
    return html`<div class="act" ref=${this.setBox} onKeyDown=${this.escape}>${this.step()}</div>`;
  }

  step() {
    const { action, id, memory, chain } = this.props;
    const { step, input, busy, result, error, est, estError } = this.state;
    const spending = SPENDING.has(action);
    const label = LABELS[action] ?? action;
    if (step === "closed") return html`<button type="button" onClick=${this.open}>${`${label}…`}</button>`;
    if (step === "form")
      return html`<form class="action filters row" onSubmit=${this.review} aria-label=${label}>${this.fields()}
        <button type="submit">Review</button> <button type="button" onClick=${this.close}>Cancel</button></form>`;
    if (step === "confirm")
      return html`<div class="action" role="group" aria-label=${`${label}: confirm`}>
        <p dir="auto">${confirmText(action, { memory, chain, input, id })}</p>
        ${spending ? estimateView(est, estError) : null}
        <${ErrorBox} error=${error} />
        <button type="button" onClick=${this.confirm} disabled=${busy || (spending && (!est || !!est.refusal))}>${busy ? "Working…" : `Yes, ${label.toLowerCase()}`}</button> <button type="button" onClick=${this.close}>Cancel</button>
      </div>`;
    return html`<div class="action" role="status">
      <p>${`${label}: done. The server answered:`}</p>
      ${result?.memoryId ? html`<p><a href=${link("memories", result.memoryId)}>${`Open ${result.memoryId}`}</a></p>` : null}
      ${jsonView(result)}
      <button type="button" onClick=${this.finish}>Close and reload</button>
    </div>`;
  }
}

/** @param {any} a @param {string} tz */
const auditView = (a, tz) => html`<section class="audit">
  <h3 dir="auto">${`${when(a.at, tz)} · ${a.action} · reason ${a.reason ?? "—"} · source ${a.source ?? "unknown (before M6)"}`}</h3>
  ${table({ columns: ["Field", "Before", "After"], rows: auditDiff(a.before, a.after).map((d) => ({ key: d.field, cells: [d.field, d.before, d.after] })), empty: "No field changed." })}
</section>`;

/**
 * The detail page body, exported for the XSS test. A deleted memory (no row, audit kept) shows its last value and Undelete when its last change was the delete.
 * @param {any} d @param {string} tz @param {() => void} reload @param {string} [id]
 */
export function detailView(d, tz, reload, id = d.memory?.id) {
  const m = d.memory;
  const last = d.audit[d.audit.length - 1];
  const actions = actionsFor(d);
  const sc = d.source_conversation;
  return html`<p><a href=${link("memories")}>← Memory</a></p>
    <h1 dir="auto">${m ? m.title : `${last?.before?.title ?? id} (deleted)`}</h1>
    ${m
      ? html`<p class="prompt" dir="auto">${m.content}</p>
        ${facts([
          ["Id", m.id], ["Kind", m.kind], ["Project", projectText(m.project)], ["State", m.state], ["Valid from", m.valid_from], ["Confidence", num(m.confidence)], ["Source", m.source ?? "unknown (before M6)"],
          ["Recorded by", m.recorded_by], ["Embedding", m.has_embedding ? "yes" : "none (keyword search only)"], ["Created", when(m.created_at, tz)], ["Updated", when(m.updated_at, tz)], ["Last reviewed", when(m.last_reviewed_at, tz)],
        ])}`
      : html`<p class="warn">${actions.includes("undelete") ? "This memory is deleted. Undelete brings it back as it was, with the rows deleted with it." : "This memory is gone and cannot be undeleted: its last change was not a delete (it expired, or was promoted or restored)."}</p>`}
    <div class="actions row">${actions.map((a) => html`<${Act} key=${a} action=${a} id=${id ?? null} memory=${m} chain=${d.chain} onDone=${reload} />`)}</div>
    <h2>Chain</h2>
    ${m ? table(chainTable(d.chain, m, tz)) : empty("A deleted memory has no chain on record; its rows come back with Undelete.")}
    <h2>Audit</h2>
    ${d.audit.length ? d.audit.map((/** @type {any} */ a) => auditView(a, tz)) : empty("No audit row. Every change through the store writes one.")}
    <h2>Save decisions</h2>
    ${table(decisionTable(d.decisions, tz))}
    <h2>Source conversation</h2>
    ${sc
      ? facts([["Conversation", html`<a href=${link("conversations", sc.id)}>${sc.id}</a>`], ["Client", sc.client], ["Profile", sc.profile ?? "agent"], ["Project", sc.project], ["First", when(sc.first_at, tz)], ["Last", when(sc.last_at, tz)]])
      : empty("No source conversation: memories added from the CLI or this page have none; reflection records the conversation it read.")}
    <h2>Injected into</h2>
    ${table(retrievalTable(d.injected, tz, "Not injected yet. A turn whose search ranks this memory above the floor gets it in its context block."))}
    <h2>Below the floor</h2>
    ${table(retrievalTable(d.below_floor, tz, "Never a candidate below the floor. Searches keep up to 8 candidates that scored under the cosine floor."))}`;
}

/** @param {import("../app.js").PageProps & { id: string }} p */
export const Memory = ({ id, tz }) => html`<${Load} load=${() => get(`memories/${encodeURIComponent(id)}`)} view=${(/** @type {any} */ d, /** @type {() => void} */ reload) => detailView(d, tz, reload, id)} />`;
