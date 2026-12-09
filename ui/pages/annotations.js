// @ts-check
// Annotations & eval (§7.1, §13): what did I flag, did the fix work? Flags with target, label, expected reference, note, status and compare
// group; export JSONL; eval runs with pass / fail per case per engine version; verdicts on pending cases, the memory_baseline one blind:
// answers A and B in the stored order, the arm hidden until the person picks, then both arms' tokens, cost and duration (§13 step 5).
import { Component } from "../vendor/preact.module.js";
import { html, table, facts, empty, ErrorBox, Load, whenCell } from "../lib/view.js";
import { get, href, post } from "../lib/api.js";
import { link, writeState } from "../lib/url.js";
import { money, ms, num, when } from "../lib/format.js";
import { jsonView } from "../lib/json-view.js";
import { Act, FLAG_LABELS } from "./memory.js";

const PAGE = 50;
const RUNS = 8; // eval runs read into the per-case matrix, newest first
const COMPARE_LABELS = ["bad_answer", "wrong_model", "too_expensive", "slow"];
const LABELS = [...new Set([...Object.values(FLAG_LABELS).flat(), "benchmark"])]; // benchmark marks are made on the Conversation page, listed here

/** The URL's filters as the API query. @param {Record<string, string>} state */
export const annotationQuery = (state) => ({ status: state.status, label: state.label, target_kind: state.target_kind, cursor: state.cursor, limit: PAGE });

/** The page of a flag's target, when it has one (a request or turn opens through its conversation, which the flag does not carry). @param {string} kind @param {string} id */
export const targetHref = (kind, id) =>
  kind === "memory" ? link("memories", id) : kind === "conversation" ? link("conversations", id) : kind === "reflection_run" ? link("reflection", id) : undefined;

/** The export link for the list's status and label filters (§13 step 3). @param {Record<string, string>} state */
export const exportHref = (state) => href(`annotations/export.jsonl${writeState({ status: state.status, label: state.label })}`);

/** A memory that no longer exists reads as deleted (§7.2); its page offers undelete when it can. @param {number | null | undefined} deleted */
const gone = (deleted) => (deleted ? " (deleted)" : "");

/** @param {any[]} items @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const annotationTable = (items, tz) => ({
  columns: ["Created", "Flag", "Target", "Label", "Expected", "Note", "Status", "Compare group", "Resolution"],
  rows: items.map((a) => ({
    key: a.id,
    href: link("annotations", a.id),
    cls: a.status === "open" ? undefined : "muted",
    cells: [
      whenCell(a.created_at, tz), a.id, { text: `${a.target_kind} ${a.target_id}${gone(a.target_deleted)}`, href: targetHref(a.target_kind, a.target_id) }, a.label,
      a.ref_id ? { text: `${a.ref_id}${gone(a.ref_deleted)}`, href: link("memories", a.ref_id) } : "—", a.note ?? "—", a.status,
      a.compare_group ? { text: a.compare_group, href: link("models", a.compare_group) } : "—", a.resolution ?? "—",
    ],
  })),
  empty: "No flag matches. Flag a request, conversation, memory or reflection run from its page; flags wait here and in the Inbox.",
});

/**
 * A case's result in words: `short` for the matrix, `why` for the detail. Unknown is never a pass: pending, n/a and inconclusive say so.
 * @param {{ label: string, passed: number | null, detail: any }} r @returns {{ short: string, why: string | null }}
 */
export function outcomeOf(r) {
  const d = r.detail ?? {};
  if (r.label === "memory_baseline" && d.verdict !== undefined)
    return { short: r.passed === 1 ? "passed" : r.passed === 0 ? "failed" : "same", why: r.passed === 1 ? "the answer with memory was better" : r.passed === 0 ? "the answer without memory was better" : "no difference" };
  if (r.passed === 1) return { short: "passed", why: null };
  if (r.passed === 0) return { short: "failed", why: null };
  if (d.na) return { short: "n/a", why: d.reason ?? null };
  if ((r.label === "memory_baseline" || COMPARE_LABELS.includes(r.label)) && d.verdict === undefined) return { short: "pending", why: "waits for your verdict" };
  return { short: "inconclusive", why: d.reason ?? null };
}

/** Eval runs, newest first. @param {any[]} runs @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const evalRunTable = (runs, tz) => ({
  columns: ["At", "Run", "Engine version", "Source", "Cases", "Passed"],
  rows: runs.map((r) => ({ key: r.id, href: link("annotations", r.id), cells: [whenCell(r.at, tz), r.id, r.version ?? "unknown", r.source, { text: num(r.cases), cls: "num" }, { text: num(r.passed), cls: "num" }] })),
  empty: "No eval run yet. Run eval below (or commons eval) runs every open flag on the current engine.",
});

/**
 * Pass / fail per case per engine version: one row per flag, one column per eval run (newest first), so a regression on an old case shows.
 * @param {{ run: any, results: any[] }[]} runs @param {string} tz @returns {import("../lib/view.js").TableModel}
 */
export function evalMatrix(runs, tz) {
  /** @type {Map<string, any>} */
  const cases = new Map();
  for (const { results } of runs) for (const r of results) if (!cases.has(r.annotation_id)) cases.set(r.annotation_id, r);
  return {
    columns: ["Flag", "Label", ...runs.map(({ run }) => `${run.version ?? "unknown"} · ${when(run.at, tz)}`)],
    rows: [...cases.values()].map((c) => ({
      key: c.annotation_id,
      href: link("annotations", c.annotation_id),
      cells: [c.annotation_id, c.label, ...runs.map(({ results }) => {
        const r = results.find((x) => x.annotation_id === c.annotation_id);
        return r ? outcomeOf(r).short : "—";
      })],
    })),
    empty: "No case evaluated yet.",
  };
}

/**
 * The memory_baseline view's model. Before a verdict: the model and answers A and B only (what the API returns). After: each slot with its
 * arm, tokens, cost and duration, and what the verdict meant.
 * @param {any} d
 */
export function baselineModel(d) {
  if (!d.order || d.verdict === undefined) return { blind: true, model: d.model, answers: [{ slot: "A", ...d.a }, { slot: "B", ...d.b }] };
  const arms = d.order.map((/** @type {string} */ o) => (o === "with" ? { arm: "with memory", ...d.with_memory } : { arm: "without memory", ...d.without_memory }));
  return {
    blind: false, model: d.model, verdict: d.verdict === "same" ? "same" : `${String(d.verdict).toUpperCase()} better`, note: d.note ?? null, memory_ids: d.memory_ids ?? [],
    answers: [{ slot: "A", ...d.a, ...arms[0] }, { slot: "B", ...d.b, ...arms[1] }],
  };
}

/** Both arms side by side once revealed: the price of memory next to its benefit. @param {any[]} answers @returns {import("../lib/view.js").TableModel} */
export const armTable = (answers) => ({
  columns: ["Answer", "Arm", "Tokens in", "Tokens out", "Cache read / write", "Cost", "Duration", "Error"],
  rows: answers.map((a) => ({
    key: a.slot,
    cells: [a.slot, a.arm, { text: num(a.usage_input), cls: "num" }, { text: num(a.usage_output), cls: "num" }, `${num(a.cache_read)} / ${num(a.cache_write)}`, { text: money(a.cost), cls: "num" }, { text: ms(a.ms), cls: "num" }, a.error ?? "—"],
  })),
});

/**
 * A pending case's verdict: memory_baseline as blind A / B (the arm comes back with the answer, after the pick); compare labels as passed,
 * failed or inconclusive. A verdict calls no model; it is sent at once and the run is read again.
 * @typedef {{ runId: string, result: any, onDone: () => void }} VerdictProps
 * @extends {Component<VerdictProps, { busy: boolean, error: Error | null }>}
 */
export class Verdict extends Component {
  /** @param {VerdictProps} props */
  constructor(props) {
    super(props);
    this.state = { busy: false, error: null };
    /** @type {HTMLInputElement | null} */
    this.note = null;
    this.setNote = (/** @type {HTMLInputElement | null} */ el) => void (this.note = el);
    /** @param {Record<string, any>} body */
    this.send = async (body) => {
      const { runId, result } = this.props;
      const note = this.note?.value.trim();
      this.setState({ busy: true, error: null });
      try {
        await post(`eval/results/${encodeURIComponent(runId)}/${encodeURIComponent(result.annotation_id)}`, { ...body, ...(note ? { note } : {}) });
        this.setState({ busy: false });
        this.props.onDone();
      } catch (e) {
        this.setState({ busy: false, error: /** @type {Error} */ (e) });
      }
    };
  }
  render() {
    const { result } = this.props;
    const { busy, error } = this.state;
    const note = html`<label>Note (optional)<input ref=${this.setNote} maxLength=${2000} size=${40} /></label>`;
    /** @param {string} label @param {Record<string, any>} body */
    const button = (label, body) => html`<button type="button" disabled=${busy} onClick=${() => this.send(body)}>${label}</button>`;
    if (result.label !== "memory_baseline")
      return html`<div class="action" role="group" aria-label="Verdict">${note} ${button("Passed", { passed: 1 })} ${button("Failed", { passed: 0 })} ${button("Inconclusive", { passed: null })}<${ErrorBox} error=${error} /></div>`;
    const m = baselineModel(result.detail);
    if (!m.blind)
      return html`<p>${`Your verdict: ${m.verdict} (${outcomeOf(result).why}).${m.note ? ` Note: ${m.note}` : ""}`}</p>
        ${answersView(m.answers)}
        ${table(armTable(m.answers))}
        <p class="muted">${`Memories in the with-memory body: ${m.memory_ids.join(", ") || "none"}. You can change the verdict:`}</p>
        <div class="action" role="group" aria-label="Change the verdict">${note} ${button("A better", { verdict: "a" })} ${button("B better", { verdict: "b" })} ${button("Same", { verdict: "same" })}<${ErrorBox} error=${error} /></div>`;
    return html`<p class="note">${`Two answers from ${m.model ?? "the served model"} to the same request, one with the memory block and one without, in a random order. Which arm is which stays hidden until you pick.`}</p>
      ${answersView(m.answers)}
      <div class="action" role="group" aria-label="Which answer is better?">${note} ${button("A better", { verdict: "a" })} ${button("B better", { verdict: "b" })} ${button("Same", { verdict: "same" })}<${ErrorBox} error=${error} /></div>`;
  }
}

/** Answers A and B as recorded text. @param {any[]} answers */
const answersView = (answers) =>
  html`<div class="row">${answers.map((a) => html`<section class="turn"><h3>${`Answer ${a.slot}${a.arm ? ` (${a.arm})` : ""}`}</h3>
    ${a.error ? html`<p class="error">${`The call failed: ${a.error}`}</p>` : null}<pre class="raw" dir="auto">${a.answer || "(empty answer)"}</pre></section>`)}</div>`;

/** One eval run: each case's outcome, its detail, and a verdict where one is pending (exported for the XSS test). @param {any} d @param {string} tz @param {() => void} reload */
export function evalRunView(d, tz, reload) {
  const r = d.run;
  return html`<p><a href=${link("annotations")}>← Annotations & eval</a></p>
    <h1>${`Eval run ${r.id}`}</h1>
    ${facts([["At", when(r.at, tz)], ["Engine version", r.version ?? "unknown"], ["Source", r.source], ["Cases", num(r.cases)], ["Passed", num(r.passed)]])}
    ${d.results.length ? d.results.map((/** @type {any} */ res) => {
      const o = outcomeOf(res);
      const verdict = res.label === "memory_baseline" || COMPARE_LABELS.includes(res.label);
      return html`<section class="turn">
        <h3>${`${res.annotation_id} · ${res.label} · ${o.short}`}</h3>
        ${facts([["Target", res.target_kind ? `${res.target_kind} ${res.target_id}` : "—"], ["Flag status", res.status ?? "—"], ["Why", o.why]])}
        ${verdict && !(res.detail?.na) ? html`<${Verdict} runId=${r.id} result=${res} onDone=${reload} />` : null}
        ${res.label === "memory_baseline" ? null : html`<details><summary>Detail</summary>${jsonView(res.detail)}</details>`}
        ${res.detail?.compare_group ? html`<p><a href=${link("models", res.detail.compare_group)}>${`Compare group ${res.detail.compare_group}`}</a></p>` : null}
      </section>`;
    }) : empty("This run had no case.")}`;
}

/** One flag: its facts, actions (resolve, eval, compare a request) and its results in the latest eval runs (exported for the XSS test). @param {any} a @param {{ run: any, results: any[] }[]} runs @param {string} tz @param {() => void} reload */
export function annotationView(a, runs, tz, reload) {
  const target = targetHref(a.target_kind, a.target_id);
  const history = runs.flatMap(({ run, results }) => results.filter((x) => x.annotation_id === a.id).map((x) => ({ run, x })));
  return html`<p><a href=${link("annotations")}>← Annotations & eval</a></p>
    <h1>${`Flag ${a.id}`}</h1>
    ${facts([
      ["Target", target ? html`<a href=${target}>${`${a.target_kind} ${a.target_id}${gone(a.target_deleted)}`}</a>` : `${a.target_kind} ${a.target_id}`], ["Label", a.label],
      ["Expected", a.ref_id ? html`<a href=${link("memories", a.ref_id)}>${`${a.ref_id}${gone(a.ref_deleted)}`}</a>` : null], ["Note", a.note], ["Status", a.status], ["Created", when(a.created_at, tz)],
      ["Compare group", a.compare_group ? html`<a href=${link("models", a.compare_group)}>${a.compare_group}</a>` : null], ["Resolution", a.resolution], ["Resolved", when(a.resolved_at, tz)],
    ])}
    <div class="actions row">
      <${Act} action="resolve" id=${a.id} onDone=${reload} />
      <${Act} action="eval" id=${a.id} onDone=${reload} />
      ${a.target_kind === "request" ? html`<${Act} action="compare" id=${a.target_id} defaults=${{ annotation_id: a.id }} onDone=${reload} />` : null}
    </div>
    <h2>Eval results</h2>
    ${table({
      columns: ["Eval run", "At", "Engine version", "Outcome", "Why"],
      rows: history.map(({ run, x }) => ({ key: run.id, href: link("annotations", run.id), cells: [run.id, whenCell(run.at, tz), run.version ?? "unknown", outcomeOf(x).short, outcomeOf(x).why ?? "—"] })),
      empty: `Not in the latest ${RUNS} eval runs. Run eval above evaluates this flag on the current engine.`,
    })}`;
}

/**
 * Benchmark candidates (M10.6 §6.2) as a table model: conversations with measurable trouble, each linking to its conversation, where a request is
 * added to the benchmark. A model review (when one was run) shows beside the numbers. @param {any[]} items
 */
export const candidatesModel = (items) => ({
  columns: ["Conversation", "Score", "Why", "In the set", "Model review"],
  rows: items.map((c) => ({
    key: c.conversation_id,
    href: link("conversations", c.conversation_id),
    cells: [
      c.conversation_id, { text: num(Math.round(c.score * 100) / 100), cls: "num" }, c.reasons.map((/** @type {any} */ r) => `${r.code} ${num(Math.round(r.value * 1e4) / 1e4)}`).join(", "),
      c.marked ? "yes" : "—", c.review ? `${c.review.problematic ? "problematic" : "fine"} (${c.review.kind}): ${c.review.reason}` : "—",
    ],
  })),
  empty: "No conversation with measurable trouble in the last 30 days. Candidates come from cost per turn, searches, oversized or failed tool results, abandoned turns, fallbacks, errors and long loops.",
});

/** The latest eval runs with their results, newest first. */
async function latestRuns() {
  const { items } = await get("eval/runs");
  const details = await Promise.all(items.slice(0, RUNS).map((/** @type {any} */ r) => get(`eval/runs/${encodeURIComponent(r.id)}`)));
  return { items, details };
}

/** The list page body (exported for the XSS test). @param {any} page @param {{ items: any[], details: any[] }} runs @param {Record<string, string>} state @param {string} tz */
export function listView(page, runs, state, tz) {
  const { cursor, ...filters } = state;
  return html`${table(annotationTable(page.items, tz))}
    <nav class="pager" aria-label="Pages">
      ${cursor ? html`<a href=${link("annotations", null, filters)}>First page</a>` : null}
      ${page.next ? html`<a href=${link("annotations", null, { ...filters, cursor: page.next })}>Next page</a>` : null}
    </nav>
    <h2>Pass / fail per case per engine version</h2>
    <p class="muted">${`The latest ${RUNS} eval runs, newest first; a case's row opens the flag.`}</p>
    ${table(evalMatrix(runs.details, tz))}
    <h2>Eval runs</h2>
    ${table(evalRunTable(runs.items, tz))}`;
}

/** @param {string} name @param {string} label @param {Record<string, string>} state @param {string[]} options */
const select = (name, label, state, options) => html`<label>${label}<select name=${name} value=${state[name] ?? ""}>
  <option value="">any</option>${options.map((o) => html`<option value=${o}>${o}</option>`)}
</select></label>`;

/** Applies the filters: a new hash, from the first page. @param {SubmitEvent} e */
function apply(e) {
  e.preventDefault();
  /** @type {Record<string, string>} */
  const state = {};
  for (const [k, v] of new FormData(/** @type {HTMLFormElement} */ (e.currentTarget))) if (typeof v === "string" && v) state[k] = v;
  location.hash = link("annotations", null, state);
}

/** @param {import("../app.js").PageProps} p */
export function Annotations({ id, state, tz }) {
  if (id !== null && id.startsWith("ev_")) // eval run ids are minted ev_…, flags an_…
    return html`<${Load} load=${() => get(`eval/runs/${encodeURIComponent(id)}`)} view=${(/** @type {any} */ d, /** @type {() => void} */ reload) => evalRunView(d, tz, reload)} />`;
  if (id !== null) {
    const load = async () => {
      const [page, runs] = await Promise.all([get("annotations", { id }), latestRuns()]);
      if (!page.items.length) throw new Error(`flag ${id} not found`);
      return { a: page.items[0], runs: runs.details };
    };
    return html`<${Load} load=${load} view=${(/** @type {any} */ d, /** @type {() => void} */ reload) => annotationView(d.a, d.runs, tz, reload)} />`;
  }
  const load = async () => {
    const [page, runs] = await Promise.all([get("annotations", annotationQuery(state)), latestRuns()]);
    return { page, runs };
  };
  return html`<h1>Annotations & eval</h1>
    <form class="filters row" onSubmit=${apply} role="search">
      ${select("status", "Status", state, ["open", "resolved", "wont_fix"])}
      ${select("label", "Label", state, LABELS)}
      ${select("target_kind", "Target", state, Object.keys(FLAG_LABELS))}
      <button type="submit">Apply</button> <a href=${link("annotations")}>Clear</a>
      <a href=${exportHref(state)} download="annotations.jsonl">Export JSONL</a>
    </form>
    <div class="actions row"><${Act} action="eval" id=${null} onDone=${() => {}} /></div>
    <${Load} load=${load} view=${(/** @type {any} */ d) => listView(d.page, d.runs, state, tz)} />
    <h2>Benchmark candidates</h2>
    <div class="actions row"><${Act} action="benchmark_review" id=${null} onDone=${() => {}} /></div>
    <p class="muted">Free, from the last 30 days: nothing is added for you. Open a conversation and use Add to benchmark on the request you want as a case (10–20 across kinds).</p>
    <${Load} load=${() => get("benchmark/candidates", { range: "30d", top: 20 })} view=${(/** @type {any} */ d) => table(candidatesModel(d.items))} />`;
}
