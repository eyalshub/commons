// @ts-check
// Inline SVG charts (§7.3): line, bar, stacked bar, sparkline. Each returns { svg, table }: the picture and the same numbers as a text table.
// Colours come from classes (style.css): the CSP allows no inline style.
import { html } from "./view.js";
import { num } from "./format.js";

/** @typedef {{ name: string, values: (number | null)[] }} Series */
/** @typedef {{ title: string, labels: string[], series: Series[], format?: (n: number | null) => string }} ChartData */

const W = 600, H = 160, PAD = 6;

/** A linear map from `domain` to `range`; a flat domain maps to the range's start. @param {[number, number]} domain @param {[number, number]} range */
export function scale([d0, d1], [r0, r1]) {
  const k = d1 === d0 ? 0 : (r1 - r0) / (d1 - d0);
  return (/** @type {number} */ v) => r0 + (v - d0) * k;
}

const round = (/** @type {number} */ n) => Math.round(n * 100) / 100;
/** A drawable value: non-finite values (null, NaN, ±Infinity) draw nothing. @param {number | null | undefined} v */
const val = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The text table behind a chart: one row per label, one column per series. @param {ChartData} d */
function tableOf(d) {
  const f = d.format ?? num;
  return html`<table class="chart-table">
    <caption>${d.title}</caption>
    <thead><tr><th scope="col"></th>${d.series.map((s) => html`<th scope="col">${s.name}</th>`)}</tr></thead>
    <tbody>${d.labels.map((label, i) => html`<tr><th scope="row" dir="auto">${label}</th>${d.series.map((s) => html`<td>${f(s.values[i] ?? null)}</td>`)}</tr>`)}</tbody>
  </table>`;
}

/** @param {ChartData} d @param {any} body @param {number} [w] @param {number} [h] */
const frame = (d, body, w = W, h = H) => html`<svg class="chart" viewBox=${`0 0 ${w} ${h}`} role="img" aria-label=${d.title} preserveAspectRatio="none">${body}</svg>`;

/** Path data for one series, broken at every missing value; a lone point is a zero-length segment (a dot under the round cap). @param {(number | null)[]} values @param {(i: number) => number} x @param {(v: number) => number} y */
function pathOf(values, x, y) {
  let d = "";
  values.forEach((raw, i) => {
    const v = val(raw);
    if (v === null) return;
    const open = i > 0 && val(values[i - 1]) !== null;
    d += `${open ? "L" : "M"}${round(x(i))} ${round(y(v))} `;
    if (!open && val(values[i + 1]) === null) d += "h0 ";
  });
  return d.trim();
}

/** @param {ChartData} d @param {number} w @param {number} h */
function lines(d, w, h) {
  const vs = /** @type {number[]} */ (d.series.flatMap((s) => s.values.map(val)).filter((v) => v !== null));
  const x = scale([0, Math.max(1, d.labels.length - 1)], [PAD, w - PAD]);
  const toY = scale([Math.min(0, ...vs), Math.max(0, ...vs)], [h - PAD, PAD]);
  const y = (/** @type {number} */ v) => Math.min(h - PAD, Math.max(PAD, toY(v))); // never outside the frame
  return d.series.map((s, i) => html`<path class=${`line s${i}`} d=${pathOf(s.values, x, y)} />`);
}

/** @param {ChartData} d */
export function line(d) {
  return { svg: frame(d, lines(d, W, H)), table: tableOf(d) };
}

/** A small line of the first series, for a tile. @param {ChartData} d */
export function sparkline(d) {
  const one = { ...d, series: d.series.slice(0, 1) };
  return { svg: frame(one, lines(one, 120, 28), 120, 28), table: tableOf(one) };
}

/** Bars, one per label; with several series, stacked in series order. @param {ChartData} d */
function bars(d) {
  // bars show values ≥ 0 (a negative draws nothing); the table behind keeps the real value
  const part = (/** @type {Series} */ s, /** @type {number} */ i) => Math.max(0, val(s.values[i]) ?? 0);
  const totals = d.labels.map((_, i) => d.series.reduce((sum, s) => sum + part(s, i), 0));
  const y = scale([0, Math.max(0, ...totals)], [H - PAD, PAD]);
  const band = (W - 2 * PAD) / Math.max(1, d.labels.length);
  const gap = Math.min(4, band / 6);
  return d.labels.flatMap((label, i) => {
    let base = H - PAD;
    return d.series.map((s, k) => {
      const v = part(s, i);
      const height = round(H - PAD - y(v));
      base -= height;
      return html`<rect class=${`bar s${k}`} x=${round(PAD + i * band + gap)} y=${round(base)} width=${round(band - 2 * gap)} height=${height}><title>${`${label} ${s.name}: ${(d.format ?? num)(s.values[i] ?? null)}`}</title></rect>`;
    });
  });
}

/** @param {ChartData} d */
export function bar(d) {
  const one = { ...d, series: d.series.slice(0, 1) };
  return { svg: frame(one, bars(one)), table: tableOf(one) };
}

/** @param {ChartData} d */
export function stackedBar(d) {
  return { svg: frame(d, bars(d)), table: tableOf(d) };
}
