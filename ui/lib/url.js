// @ts-check
// Page and filters live in the URL hash (`#/<page>[/<id>]?<filters>`): the server serves one index.html, so routes never reach it.

/** Filters from a query string, empty values dropped. @param {string} search @returns {Record<string, string>} */
export function readState(search) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of new URLSearchParams(search)) if (v !== "") out[k] = v;
  return out;
}

/** A query string (`?a=1`, or "" for none) from filters; empty, null and undefined values are left out. @param {Record<string, string | null | undefined>} state */
export function writeState(state) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(state)) if (v !== undefined && v !== null && v !== "") q.set(k, v);
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** Page, id and filters of a hash. @param {string} hash */
export function route(hash) {
  const [path = "", search = ""] = hash.replace(/^#\/?/, "").split("?", 2);
  const [page, id] = path.split("/", 2);
  return { page: page || "overview", id: id ? decodeURIComponent(id) : null, state: readState(search) };
}

/** The hash of a page. @param {string} page @param {string | null} [id] @param {Record<string, string | null | undefined>} [state] */
export const link = (page, id = null, state = {}) => `#/${page}${id === null ? "" : `/${encodeURIComponent(id)}`}${writeState(state)}`;
