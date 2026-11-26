// @ts-check
// Routing (routing ladder §6.6): everything routing measures on one page. The M11 savings, cap, deciders and tier/regret tables (moved off Cost),
// then the ladder table, the classifier table, Jev (Jev router §9), grader agreement and the last 50 ladder decisions.
import { html, Load, table, facts, whenCell } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { money, num } from "../lib/format.js";

const RANGES = [["1d", "Today"], ["7d", "7 days"], ["30d", "30 days"]];
const cellNum = (/** @type {string} */ text) => ({ text, cls: "num" });
const pct = (/** @type {number | null | undefined} */ p) => (p === null || p === undefined ? "n/a" : `${Math.round(p * 100)}%`);

/** Regret per first tier as "fast 8% (3/37)"; n/a below 5 conversations. @param {Record<string, any>} by */
export const regretText = (by) =>
  Object.entries(by ?? {}).map(([k, r]) => `${k} ${pct(r.pct)} (${r.regretted}/${r.conversations})`).join(" · ") || "no routed chats";

/** M11 §6.5 / Amendment A §10.3: saved by routing against the baseline, regret, deciders and tiers, the routing cap. @param {any} r */
export function routingView(r) {
  const saved = r.saved_usd === null ? `n/a (${r.reason ?? "unknown"})` : `${money(r.saved_usd)} (${pct(r.saved_pct)})`;
  return html`<h2>Savings and cap (commons-auto)</h2>
    ${r.cap.over ? html`<p class="warn">Over routing.daily_cap_usd (${money(r.cap.spent_today_usd)} of ${money(r.cap.cap_usd)} today): new chats bind fast, no upgrades.</p>` : ""}
    ${facts([
      ["Saved by routing", saved], ["Baseline", r.baseline ? `${r.baseline}: ${r.baseline_usd === null ? "n/a" : money(r.baseline_usd)}` : "n/a"],
      ["Actual", money(r.actual_usd)], ["Classifier overhead", money(r.overhead_usd)], ["Regret", regretText(r.regret.by_tier)], ["Classifier failures", num(r.classifier_failures)],
    ])}
    ${table({
      columns: ["Tier", "Chats", "Actual"],
      rows: Object.entries(r.tiers).map(([t, v]) => ({ key: t, cells: [t, cellNum(num(/** @type {any} */ (v).conversations)), cellNum(money(/** @type {any} */ (v).actual_usd))] })),
      empty: "No routed chat in this range.",
    })}
    ${table({
      columns: ["First model", "Tier", "Chats", "Explored", "Actual", "Regret"],
      rows: (r.models ?? []).map((/** @type {any} */ m) => {
        const g = r.regret.by_model?.[m.model];
        return { key: m.model, cells: [m.model, m.tier, cellNum(num(m.conversations)), cellNum(num(m.explored)), cellNum(money(m.actual_usd)), g ? `${pct(g.pct)} (${g.regretted}/${g.conversations})` : "n/a"] };
      }),
      empty: "No routed chat in this range.",
    })}
    <p class="muted">Decided by: ${Object.entries(r.deciders).map(([k, n]) => `${k} ${n}`).join(" · ")}. Regret = share of chats later upgraded or showing a regenerate / correction; high saving with low regret is the goal. Once ladder chats exist, these tables count only the chats without a ladder decision.</p>`;
}

/** Reflection's success; both values when the judge disagrees by more than 0.2. @param {any} l */
const successText = (l) =>
  l.success !== null && l.judgeSuccess !== null && Math.abs(l.success - l.judgeSuccess) > 0.2 ? `${pct(l.success)} (judge ${pct(l.judgeSuccess)})` : pct(l.success);

/** One row per family × rung × model of the first ladder decision. @param {any[]} rows @returns {import("../lib/view.js").TableModel} */
export const ladderTable = (rows) => ({
  columns: ["Family", "Rung", "Model", "Chats", "Graded", "Success", "Escalated", "Cost / chat", "Tokens / chat", "Score"],
  rows: rows.map((l) => ({
    key: `${l.family}|${l.rung}|${l.model}`,
    cells: [l.family, cellNum(num(l.rung)), l.model, cellNum(num(l.conversations)), cellNum(num(l.graded)), cellNum(successText(l)), cellNum(pct(l.escalatedPct)),
      cellNum(l.costPerConv === null ? "n/a" : money(l.costPerConv)), cellNum(l.tokensPerConv === null ? "n/a" : num(Math.round(l.tokensPerConv))), cellNum(l.score === null ? "n/a" : l.score.toFixed(2))],
  })),
  empty: "No ladder chat in this range.",
});

/** One row per classifier model × prompt version. @param {any[]} rows @returns {import("../lib/view.js").TableModel} */
export const classifierTable = (rows) => ({
  columns: ["Classifier", "Prompt", "Decisions", "Label ok (reflection)", "Label ok (judge)", "Stepped by confidence"],
  rows: rows.map((c) => ({
    key: `${c.classifierModel}|${c.classifierPrompt}`,
    cells: [c.classifierModel, c.classifierPrompt ?? "—", cellNum(num(c.decisions)), cellNum(pct(c.labelOkReflection)), cellNum(pct(c.labelOkJudge)), cellNum(pct(c.steppedByConfidencePct))],
  })),
  empty: "No classifier decision in this range.",
});

/** Jev router §9: what Jev judged in the range (facts, family × rung, what each judgment led to); nothing when the range has no judgment. @param {any} r */
export function jevView(r) {
  const j = r.jev;
  if (!j) return "";
  const counts = (/** @type {Record<string, number>} */ by) => Object.entries(by).map(([k, n]) => ({ key: k, cells: [k, cellNum(num(n))] }));
  return html`<h2>Jev</h2>
    ${facts([
      ["Calls", num(j.calls)], ["Failures", num(j.failures)], ["Latency p50 / p90", `${num(j.p50_ms)} / ${num(j.p90_ms)} ms`], ["Cost", money(j.cost_usd)],
      ["Openers", num(j.openers)], ["Provisional rebinds", num(j.provisional_rebinds)], ["Upgrades", num(j.upgrades)], ["Shadow downs", num(j.shadow_down)],
      ["New-task turns (≥ 0.8)", num(j.new_task_high)], ["Prompt versions", j.prompt_versions.join(", ")],
    ])}
    ${table({ columns: ["Family", "Rung", "Judgments"], rows: j.by_family_rung.map((/** @type {any} */ c) => ({ key: `${c.family}|${c.rung}`, cells: [c.family, cellNum(num(c.rung)), cellNum(num(c.n))] })), empty: "No answered judgment in this range." })}
    ${table({ columns: ["Acted", "Judgments"], rows: counts(j.by_acted), empty: "No answered judgment in this range." })}
    <p class="muted">Counts cover answered calls; calls, failures, latency and cost cover every call. A shadow down is a lower rung Jev suggested and the router did not take.</p>`;
}

/** The latest ladder decisions, each opening its conversation. @param {any[]} rows @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const recentTable = (rows, tz) => ({
  columns: ["At", "Family", "Score", "Rung", "Pool", "Model", "Pick", "Decided by", "Outcome"],
  rows: rows.map((d, i) => ({
    key: `${d.conversationId}|${d.at}|${i}`, href: link("conversations", d.conversationId),
    cells: [whenCell(d.at, tz), d.family, cellNum(d.score === null ? "—" : num(d.score)), cellNum(num(d.rung)), cellNum(num(d.poolSize)), d.model, d.pick ?? "—", d.decidedBy, d.latestTask ?? "—"],
  })),
  empty: "No ladder decision yet: set routing.ladder and give models a family and rung.",
});

/** The page body for one answer (exported for the XSS test). @param {any} d @param {string} tz */
export function view(d, tz) {
  const a = d.agreement;
  return html`${routingView({ ...d.savings, cap: d.cap })}
    <h2>Ladder</h2>
    <p class="muted">Success: done 1, partial 0.5, failed 0, unclear left out; an escalated chat is 0 for the model it started on. Score = success − λ × cost per chat. n/a under 5 graded chats.</p>
    ${table(ladderTable(d.ladder ?? []))}
    <h2>Classifier</h2>
    ${table(classifierTable(d.classifier ?? []))}
    ${jevView(d)}
    <h2>Grader agreement</h2>
    ${a ? facts([["Chats graded by both", num(a.conversations)], ["Agree on task", pct(a.agreeTask)], ["Agree on label", pct(a.agreeLabel)]]) : html`<p class="muted">No ladder chat yet.</p>`}
    <h2>Recent decisions</h2>
    ${table(recentTable(d.recent ?? [], tz))}`;
}

/** @param {import("../app.js").PageProps} p */
export function Routing({ state, tz }) {
  const range = ["1d", "7d", "30d"].includes(state.range ?? "") ? /** @type {string} */ (state.range) : "7d";
  return html`<h1>Routing</h1>
    <nav class="seg" aria-label="Range">${RANGES.map(([k, label]) => html`<a href=${link("routing", null, { range: k })} aria-current=${k === range ? "true" : undefined}>${label}</a>`)}</nav>
    <${Load} load=${() => get("routing", { range, tz })} poll view=${(/** @type {any} */ d) => view(d, tz)} />`;
}
