// @ts-check
// Conversation detail (§7.1): why? Turns → requests, each with its route, context candidates, usage and cache split, cost, timings, typed error;
// bodies and the rebuilt forwarded body on demand; tool calls joined to results; reflection runs; events. The timeline is paged (50 requests).
import { Component } from "../vendor/preact.module.js";
import { html, table, facts, ErrorBox, empty } from "../lib/view.js";
import { get, href } from "../lib/api.js";
import { link } from "../lib/url.js";
import { money, ms, num, when } from "../lib/format.js";
import { bodyView, jsonView } from "../lib/json-view.js";
import { Act } from "./memory.js";

const quiet = () => {}; // an action's answer stays in its panel; the timeline is not reloaded under the reader

/**
 * Pages of `conversations/:id` as one timeline: a turn split across pages is one turn; requests, tool calls appended; `next` from the last page.
 * @param {any[]} pages
 */
export function mergePages(pages) {
  const last = pages[pages.length - 1];
  /** @type {Map<string, any>} */
  const turns = new Map();
  for (const p of pages)
    for (const t of p.turns) {
      const seen = turns.get(t.id);
      if (seen) seen.requests = [...seen.requests, ...t.requests];
      else turns.set(t.id, { ...t, requests: [...t.requests] });
    }
  return {
    conversation: last.conversation,
    turns: [...turns.values()].sort((a, b) => a.idx - b.idx),
    unturned: pages.flatMap((p) => p.unturned),
    tool_calls: pages.flatMap((p) => p.tool_calls),
    next: last.next,
    reflection_runs: last.reflection_runs, // the conversation's on every page
    events: last.events,
    route_decisions: last.route_decisions ?? [], // the conversation's on every page
  };
}

/**
 * The routing decisions of a conversation (M11 §6.5) as a table model: when, which tier and ladder rung, which model, who decided and why.
 * @param {any[]} decisions @param {string} tz
 */
export const routeDecisionsModel = (decisions, tz) => ({
  columns: ["At", "Tier", "Family · rung", "Model", "Decided by", "Confidence", "Reason"],
  rows: decisions.map((d, i) => ({
    key: `${d.at}|${i}`,
    cells: [
      when(d.at, tz), d.tier, d.family ? `${d.family} · ${d.rung ?? "—"}` : "—", d.model, d.decided_by,
      d.confidence === null || d.confidence === undefined ? "—" : num(d.confidence), d.reason ?? "—",
    ],
  })),
  empty: "No routing decision for this conversation: commons-auto smart routing, the ladder or Jev did not decide it (agent requests and named models are never routed).",
});

/** Parses stored JSON text for the viewer; text that is not JSON stays text. @param {string | null | undefined} text */
function parsed(text) {
  if (text === null || text === undefined) return null;
  try {
    return jsonView(JSON.parse(text));
  } catch {
    return html`<pre class="raw" dir="auto">${text}</pre>`;
  }
}

/** How a request's cost was decided. @param {any} r */
function costLine(r) {
  if (r.cost === null) return `unknown (${(r.cost_unknown_reason ?? "no reason").replaceAll("_", " ")})`;
  return `${money(r.cost)} (${r.cost_reported ? "reported" : "priced from the run snapshot"})`;
}

/** The candidates the context step weighed for this request (§7.1): injected and below the floor, each linked to its memory. @param {any[]} items */
const candidates = (items) =>
  table({
    columns: ["Rank", "Memory", "Score", "Cosine", "Keyword", "Outcome"],
    rows: items.map((c) => ({
      key: `${c.memory_id}|${c.rank}`,
      cells: [
        { text: num(c.rank), cls: "num" },
        { text: c.memory_deleted ? `${c.memory_id} (deleted)` : (c.memory_title ?? c.memory_id), href: link("memories", c.memory_id) },
        { text: num(c.score), cls: "num" }, { text: num(c.cosine), cls: "num" }, { text: num(c.keyword), cls: "num" },
        c.injected ? "injected" : "below the floor",
      ],
    })),
    empty: "No candidate: the context step did not search for this request, or found nothing.",
  });

/**
 * One request of the timeline. A hidden memory_baseline arm shows only why it is hidden (§13 step 5). `r.benchmark` (conversation pages only) is the
 * request's open benchmark mark, an annotation id or null: it picks Add or Remove, and `marked(requestId, answer)` hears the answer.
 * @param {any} r @param {string} tz @param {(requestId: string, result: any) => void} [marked]
 */
export function requestView(r, tz, marked = quiet) {
  const who = r.purpose ? `${r.origin} · ${r.purpose}` : r.origin;
  const head = html`<summary>
    <span class="mono">${`#${r.seq}`}</span><span>${when(r.at, tz)}</span><span>${who}</span><span dir="auto">${r.served_model ?? "—"}</span>
    ${r.hidden ? html`<span class="tag warn">hidden</span>` : html`
      <span class=${r.ok ? "tag" : "tag bad"}>${r.ok ? "ok" : (r.error?.code ?? "failed")}</span>
      ${r.context_status ? html`<span class="tag">${`context ${r.context_status}`}</span>` : null}
      ${r.cache_break ? html`<span class="tag warn">cache break</span>` : null}
      <span>${r.cost === null ? "cost unknown" : money(r.cost)}</span>`}
  </summary>`;
  if (r.hidden) return html`<details class="request">${head}<div class="inner"><p class="hidden-arm">${r.hidden}</p></div></details>`;
  const client = r.commons_ms !== null && r.commons_ms !== undefined && r.first_byte_ms !== null && r.first_byte_ms !== undefined ? r.commons_ms + r.first_byte_ms : null;
  return html`<details class="request">${head}<div class="inner">
    ${facts([
      ["Endpoint", r.endpoint], ["Requested → served", `${r.requested_model ?? "—"} → ${r.served_model ?? "—"} (${r.served_provider ?? "—"})`],
      ["Route source", r.route_source], ["Switched from", r.switched_from], ["Provider kind", `${r.provider_kind ?? "—"}, ${r.translated ? "translated" : "native"}${r.parse_fault ? " · parse fault" : ""}`],
      ["Usage in / out", `${num(r.usage_input)} / ${num(r.usage_output)}`], ["Cache read / write", `${num(r.cache_read)} / ${num(r.cache_write)}${r.cache_break ? " · cache break" : ""}`],
      ["Cost", costLine(r)], ["Upstream TTFB", ms(r.first_byte_ms)], ["Client TTFB", ms(client)], ["Duration", ms(r.duration_ms)],
      ["Commons time", `${ms(r.commons_ms)} (identity ${ms(r.identity_ms)}, route ${ms(r.route_ms)}, context ${ms(r.context_ms)}, embed ${ms(r.embed_ms)})`],
      ["Identity source", r.identity_source], ["Stop reason", r.stop_reason], ["Redactions", num(r.redactions)],
      ...(/** @type {[string, any][]} */ (r.dropped_fields?.length ? [["Dropped fields", r.dropped_fields.join(", ")]] : [])),
      ...(/** @type {[string, any][]} */ (r.lost_race ? [["Context", "lost the race (a newer request carried the block)"]] : [])),
      ...(/** @type {[string, any][]} */ (r.ui_memory ? [["UI memory", "the chat UI sent its own memory"]] : [])),
    ])}
    ${r.error ? html`<p class="error">${`${r.error.code} · owner ${r.error.owner ?? "unknown"}${r.error.retry ? " · retryable" : ""}: `}<span dir="auto">${r.error.message ?? ""}</span></p>` : null}
    ${r.context_items?.length ? html`<h4>Context candidates</h4>${candidates(r.context_items)}` : null}
    <div class="actions row">
      <${Act} action="flag" id=${r.id} kind="request" onDone=${quiet} />
      <${Act} action="compare" id=${r.id} defaults=${{ models: r.served_model ?? "" }} onDone=${quiet} />
      ${r.benchmark === undefined ? null : r.benchmark ? html`<${Act} action="benchmark_remove" id=${r.benchmark} kind="request" onDone=${(/** @type {any} */ res) => marked(r.id, res)} />` : html`<${Act} action="benchmark_add" id=${r.id} kind="request" onDone=${(/** @type {any} */ res) => marked(r.id, res)} />`}
    </div>
    <${RequestBodies} id=${r.id} tz=${tz} />
  </div></details>`;
}

/** A tool call joined to the request that carried its result. @param {any} tc */
export const toolView = (tc) => html`<details class="request">
  <summary><span class="mono" dir="auto">${tc.name}</span><span class="mono">${tc.tool_use_id}</span>
    <span>${tc.result_request_id ? `result in ${tc.result_request_id}` : "no result joined"}</span></summary>
  <div class="inner">
    ${facts([["Called in", tc.request_id], ["Result request", tc.result_request_id]])}
    <h4>Arguments</h4>${parsed(tc.arguments_json) ?? empty("none recorded")}
    <h4>Result</h4>${tc.result_text === null || tc.result_text === undefined ? empty("no result text") : html`<pre class="raw" dir="auto">${tc.result_text}</pre>`}
  </div>
</details>`;

/** One event. @param {any} e @param {string} tz */
export const eventView = (e, tz) => html`<tr>
  <td>${when(e.at, tz)}</td><td>${e.kind}</td><td class="mono" dir="auto">${e.code ?? "—"}</td><td>${e.owner ?? "—"}</td>
  <td dir="auto">${e.message ?? ""}${e.json ? html`<details><summary>json</summary>${parsed(e.json)}</details>` : null}</td>
</tr>`;

/**
 * Delta, bodies, events and the rebuilt forwarded body of one request, read only when asked (`requests/:id` reads body columns).
 * @extends {Component<{ id: string, tz: string }, { detail: any, forwarded: any, error: Error | null, ferror: Error | null }>}
 */
class RequestBodies extends Component {
  /** @param {{ id: string, tz: string }} props */
  constructor(props) {
    super(props);
    this.state = { detail: /** @type {any} */ (null), forwarded: /** @type {any} */ (null), error: /** @type {Error | null} */ (null), ferror: /** @type {Error | null} */ (null) };
    this.show = async () => {
      try {
        this.setState({ detail: await get(`requests/${encodeURIComponent(this.props.id)}`), error: null });
      } catch (e) {
        this.setState({ error: /** @type {Error} */ (e) });
      }
    };
    this.forward = async () => {
      try {
        this.setState({ forwarded: await get(`requests/${encodeURIComponent(this.props.id)}/forwarded`), ferror: null });
      } catch (e) {
        this.setState({ ferror: /** @type {Error} */ (e) });
      }
    };
  }
  render() {
    const { detail: d, forwarded, error, ferror } = this.state;
    const id = encodeURIComponent(this.props.id);
    return html`<div class="row">
        ${d ? null : html`<button type="button" onClick=${this.show}>Show delta and bodies</button>`}
        ${forwarded ? null : html`<button type="button" onClick=${this.forward}>Show the rebuilt forwarded body</button>`}
      </div>
      <${ErrorBox} error=${error} />
      ${d ? html`
        <h4>Delta</h4>${d.request.delta === null ? empty("no delta stored") : jsonView(d.request.delta)}
        <h4>Request (masked)</h4>${bodyView(d.request_body, { fullHref: href(`requests/${id}?full=1`), name: `${this.props.id}.request.json` })}
        <h4>Response (masked)</h4>${bodyView(d.response_body, { fullHref: href(`requests/${id}?full=1`), name: `${this.props.id}.response.json` })}
        ${d.events.length ? html`<h4>Events</h4><div class="table-wrap"><table class="list"><tbody>${d.events.map((/** @type {any} */ e) => eventView(e, this.props.tz))}</tbody></table></div>` : null}` : null}
      ${ferror ? html`<p class="error" role="alert">${`Rebuilt forwarded body: ${ferror.message}`}</p>` : null}
      ${forwarded ? html`<h4>Rebuilt forwarded body</h4>${jsonView(forwarded)}` : null}`;
  }
}

/** @param {any} c @param {string} tz */
const header = (c, tz) =>
  facts([
    ["Client", `${c.client}${c.client_version ? ` ${c.client_version}` : ""}`], ["Profile", c.profile ?? "agent"],
    ["Project", c.project ? `${c.project}${c.project_source ? ` (${c.project_source})` : ""}` : "—"], ["Bound model", c.bound_model],
    ["First", when(c.first_at, tz)], ["Last", when(c.last_at, tz)], ["Turns", num(c.turn_count)], ["Requests", num(c.request_count)],
    ["Reflected through turn", num(c.reflected_through)], ["Last reflection failure", c.last_failure],
  ]);

/** @param {any[]} runs @param {string} tz */
const runsTable = (runs, tz) =>
  table({
    columns: ["At", "Turns", "Returned", "Saved", "Unchanged", "Failed", "Failure", "Model", "Duration", "Prompt hash"],
    rows: runs.map((r) => ({
      key: r.id,
      cls: r.failure || r.failed ? "warn" : undefined,
      cells: [when(r.at, tz), `${r.from_turn}–${r.to_turn}`, num(r.memories_returned), num(r.saved), num(r.unchanged), num(r.failed), r.failure ?? (r.failed ? "partial" : "—"), r.model, ms(r.ms), r.prompt_hash ?? "—"],
    })),
    empty: "No reflection run over this conversation. The worker reflects a conversation after it has been quiet (memory.quiet_minutes).",
  });

/**
 * The detail page: first page of the timeline, then "Load more" appends the next (50 requests a page).
 * @extends {Component<{ id: string, tz: string }, { pages: any[], error: Error | null, loading: boolean, marks: Record<string, string | null> }>}
 */
export class Conversation extends Component {
  /** @param {{ id: string, tz: string }} props */
  constructor(props) {
    super(props);
    this.state = { pages: /** @type {any[]} */ ([]), error: /** @type {Error | null} */ (null), loading: true, marks: /** @type {Record<string, string | null>} */ ({}) };
    // a benchmark mark added or removed here shows at once, without reloading the timeline: the answer is the annotation row
    this.marked = (/** @type {string} */ requestId, /** @type {any} */ res) => this.setState({ marks: { ...this.state.marks, [requestId]: res?.status === "open" ? res.id : null } });
    this.more = () => void this.load(this.state.pages[this.state.pages.length - 1]?.next ?? undefined);
  }
  componentDidMount() {
    void this.load(undefined);
  }
  /** @param {string | undefined} cursor */
  async load(cursor) {
    this.setState({ loading: true });
    try {
      const page = await get(`conversations/${encodeURIComponent(this.props.id)}`, { cursor });
      this.setState({ pages: [...this.state.pages, page], error: null, loading: false });
    } catch (e) {
      this.setState({ error: /** @type {Error} */ (e), loading: false });
    }
  }
  render() {
    const { pages, error, loading, marks } = this.state;
    const view = (/** @type {any} */ r) => requestView(r.id in marks ? { ...r, benchmark: marks[r.id] } : r, tz, this.marked);
    const tz = this.props.tz;
    if (!pages.length) return html`<h1 dir="auto">${this.props.id}</h1>${loading ? html`<p class="loading" role="status">Loading…</p>` : html`<${ErrorBox} error=${error} />`}`;
    const d = mergePages(pages);
    return html`<p><a href=${link("conversations")}>← Conversations</a></p>
      <h1 dir="auto">${d.conversation.id}</h1>
      ${header(d.conversation, tz)}
      <div class="actions row">
        <${Act} action="flag" id=${d.conversation.id} kind="conversation" onDone=${quiet} />
        <${Act} action="run" id=${d.conversation.id} onDone=${quiet} />
      </div>
      <h2>Timeline</h2>
      ${d.turns.length || d.unturned.length ? null : empty("No request recorded in this conversation yet.")}
      ${d.turns.map((t) => html`<section class="turn">
        <h3>${`Turn ${t.idx}`} <span class="tag">${t.status}</span></h3>
        <p class="prompt" dir="auto">${t.prompt_text ?? ""}</p>
        <div class="actions row"><${Act} action="flag" id=${t.id} kind="turn" onDone=${quiet} /></div>
        ${t.requests.map(view)}
      </section>`)}
      ${d.unturned.length ? html`<section class="turn"><h3>Outside turns</h3><p class="muted">Side calls, Commons' own calls, count_tokens and failed requests.</p>${d.unturned.map(view)}</section>` : null}
      <${ErrorBox} error=${error} />
      ${d.next ? html`<p><button type="button" onClick=${this.more} disabled=${loading}>${loading ? "Loading…" : "Load the next 50 requests"}</button></p>` : null}
      ${d.route_decisions.length ? html`<h2>Routing decisions</h2>${table(routeDecisionsModel(d.route_decisions, tz))}` : null}
      <h2>Tool calls</h2>
      ${d.tool_calls.length ? d.tool_calls.map(toolView) : empty("No tool call in the requests shown. Agent requests that call tools list them here, joined to the request carrying the result.")}
      <h2>Reflection runs</h2>
      ${runsTable(d.reflection_runs, tz)}
      <h2>Events</h2>
      ${d.events.length
        ? html`<div class="table-wrap"><table class="list"><thead><tr><th>At</th><th>Kind</th><th>Code</th><th>Owner</th><th>Message</th></tr></thead><tbody>${d.events.map((/** @type {any} */ e) => eventView(e, tz))}</tbody></table></div>`
        : empty("No event for this conversation. Errors, refusals and decisions logged while serving it show here.")}`;
  }
}
