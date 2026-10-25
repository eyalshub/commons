// @ts-check
// The dashboard API (`dashboard-api.md`): the session is the HttpOnly cookie; errors carry the server's `{ error }` message.

export const API = "/_commons/api/v1/";

export class ApiError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** @param {Response} res */
async function answer(res) {
  const body = await res.json().catch(() => null);
  if (res.ok) return body;
  if (res.status === 401) throw new ApiError(401, "The dashboard session ended (serve restarted?). Open a fresh link: run `commons dashboard`.");
  throw new ApiError(res.status, body?.error ?? `${res.status} ${res.statusText}`);
}

/** GET a route; empty query values are left out. A 503 (the reader restarting) is tried once more. @param {string} path @param {Record<string, string | number | boolean | null | undefined>} [query] */
export async function get(path, query = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const url = `${API}${path}${q.size ? `?${q}` : ""}`;
  let res = await fetch(url, { credentials: "same-origin" });
  if (res.status === 503) res = await fetch(url, { credentials: "same-origin" });
  return answer(res);
}

/** POST a JSON body (the server needs this content type and the page's Origin, which fetch sends). @param {string} path @param {unknown} body */
export async function post(path, body) {
  return answer(await fetch(`${API}${path}`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
}

/** A download link for a GET route (an attachment answer, such as `requests/:id?full=1`). @param {string} path */
export const href = (path) => `${API}${path}`;
