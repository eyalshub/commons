// @ts-check
// JSON as DOM nodes, text only (§7.3, §10.4): every key and value is a text child, objects fold with <details>, nothing is parsed as HTML.
// Strings show unescaped between quotes (a prompt reads as written, line breaks kept), so the view is for reading, not for copying JSON.
import { html } from "./view.js";

export const VIEW_LIMIT = 1024 * 1024; // §7.3: render up to 1 MB, offer the rest as a download

/** @param {unknown} v @param {number} depth @returns {any} */
function node(v, depth) {
  if (v === null) return html`<span class="j-null">null</span>`;
  if (typeof v === "string") return html`<span class="j-str" dir="auto">${`"${v}"`}</span>`;
  if (typeof v === "number" || typeof v === "boolean") return html`<span class=${`j-${typeof v}`}>${String(v)}</span>`;
  if (typeof v !== "object") return html`<span>${String(v)}</span>`;
  const entries = Array.isArray(v) ? v.map((x, i) => /** @type {[string, unknown]} */ ([String(i), x])) : Object.entries(/** @type {object} */ (v));
  const [open, close] = Array.isArray(v) ? ["[", "]"] : ["{", "}"];
  if (!entries.length) return html`<span>${open + close}</span>`;
  return html`<details class="j-node" open=${depth < 2}>
    <summary>${`${open} ${entries.length} ${Array.isArray(v) ? "items" : "keys"} ${close}`}</summary>
    <ul class="j-list">${entries.map(([k, x]) => html`<li><span class="j-key" dir="auto">${Array.isArray(v) ? k : `"${k}"`}</span>: ${node(x, depth + 1)}</li>`)}</ul>
  </details>`;
}

/** A parsed JSON value as a collapsible tree. @param {unknown} value */
export const jsonView = (value) => html`<div class="json">${node(value, 0)}</div>`;

/** Saves `text` as a file through a browser Blob (no server write). @param {string} text @param {string} name */
function download(text, name) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * A stored body (`{ text, truncated, length }` as `requests/:id` answers): a JSON tree when it parses, else the text as is.
 * Over VIEW_LIMIT characters only the first part is shown, the whole text is a Blob download; a body the server cut links its full download.
 * @param {{ text: string, truncated: boolean, length: number } | null | undefined} body
 * @param {{ fullHref?: string, name?: string }} [opts]
 */
export function bodyView(body, opts = {}) {
  if (!body) return html`<p class="empty">No body stored (store_bodies is off for this row, or it had none).</p>`;
  const big = body.text.length > VIEW_LIMIT;
  let parsed;
  if (!big) {
    try {
      parsed = { v: JSON.parse(body.text) };
    } catch {
      parsed = undefined; // a cut or non-JSON body shows as text
    }
  }
  return html`<div class="body">
    ${body.truncated && opts.fullHref ? html`<p class="note">Cut at 1 MB of ${body.length.toLocaleString("en-US")} bytes. <a href=${opts.fullHref} download>Download the whole body</a></p>` : null}
    ${big ? html`<p class="note">Showing the first 1 MB. <button type="button" onClick=${() => download(body.text, opts.name ?? "body.json")}>Download all of it</button></p>` : null}
    ${parsed ? jsonView(parsed.v) : html`<pre class="raw" dir="auto">${big ? body.text.slice(0, VIEW_LIMIT) : body.text}</pre>`}
  </div>`;
}
