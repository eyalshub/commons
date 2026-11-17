// @ts-check
// Compare (M10.6 §7): did a change make things better? Two baseline files from measure.baselines_dir side by side, one row per metric,
// better / worse / same by the same direction table as `commons baseline diff`.
import { html, Load, table, empty } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { metricText } from "../lib/format.js";
import { DIRECTION } from "../lib/direction.js";

/**
 * The diff of two baselines as a table model, as diffBaselines in src/baseline.ts: change = b − a; same when both are 0 or |change| < 1% of |a|;
 * n/a when either side is n/a; a neutral metric that moved is "changed".
 * @param {any} a @param {any} b @returns {import("../lib/view.js").TableModel}
 */
export function compareView(a, b) {
  const names = [...new Set([...Object.keys(DIRECTION), ...Object.keys(a.metrics), ...Object.keys(b.metrics)])].filter((n) => n in a.metrics || n in b.metrics);
  return {
    columns: ["Metric", a.label, b.label, "Change", "Verdict"],
    rows: names.map((name) => {
      const x = a.metrics[name] ?? { value: null }, y = b.metrics[name] ?? { value: null };
      let change = null, verdict = "n/a";
      if (x.value !== null && y.value !== null) {
        change = y.value - x.value;
        const dir = DIRECTION[name];
        const same = (x.value === 0 && y.value === 0) || Math.abs(change) < 0.01 * Math.abs(x.value);
        verdict = same ? "same" : !dir ? "n/a" : dir === "neutral" ? "changed" : (change < 0) === (dir === "lower") ? "better" : "worse";
      }
      const sign = change !== null && change > 0 ? "+" : "";
      return {
        key: name, cls: verdict === "worse" ? "warn" : undefined,
        cells: [{ text: name.replaceAll("_", " "), cls: "mono" }, { text: metricText(name, x), cls: "num" }, { text: metricText(name, y), cls: "num" },
          { text: change === null ? "—" : sign + metricText(name, { value: change }), cls: "num" }, verdict],
      };
    }),
    empty: "Neither file holds a metric.",
  };
}

/** @param {import("../app.js").PageProps} p */
export function Compare({ state }) {
  const pick = (/** @type {Event} */ e) => {
    const f = new FormData(/** @type {HTMLFormElement} */ (/** @type {HTMLElement} */ (e.target).closest("form")));
    location.hash = link("compare", null, { a: String(f.get("a") ?? ""), b: String(f.get("b") ?? "") });
  };
  const load = async () => {
    const { items } = await get("baselines");
    const both = state.a && state.b ? await Promise.all([get(`baselines/${encodeURIComponent(state.a)}`), get(`baselines/${encodeURIComponent(state.b)}`)]) : null;
    return { items, both };
  };
  /** @param {string} key @param {string} label @param {any[]} items */
  const select = (key, label, items) => html`<label>${label} <select name=${key} onChange=${pick}>
    <option value="">—</option>${items.map((i) => html`<option value=${i.name} selected=${state[key] === i.name}>${`${i.name} (${i.range.from} to ${i.range.to})`}</option>`)}
  </select></label>`;
  return html`<h1>Compare</h1>
    <p class="muted">Baselines are files written by <span class="mono">commons baseline</span>. Lower is better for cost, tokens, depth, errors and oversize; higher for cache reads.</p>
    <${Load} load=${load} view=${(/** @type {any} */ d) => d.items.length
      ? html`<form class="row">${select("a", "Before", d.items)} ${select("b", "After", d.items)}</form>${d.both ? table(compareView(d.both[0], d.both[1])) : empty("Pick two baselines.")}`
      : empty("No baseline yet. Run commons baseline --range 7d --label <name> to write one.")} />`;
}
