import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Catalog } from "../catalog.ts";
import type { Config } from "../config.ts";
import type { EventInput } from "../events.ts";
import { digest } from "../profiles.ts";
import type { MemoryStore } from "../memory/store.ts";
import type { WorkerDeps } from "../memory/worker.ts";
import type { RecordStore } from "../record.ts";
import { writeRoutes } from "./actions.ts";
import { ApiError, Download, readRoutes, type Route } from "./api.ts";
import type { Reader } from "./reader.ts";

export type DashboardDeps = {
  config: Config; catalog: Catalog; db: DatabaseSync; store: RecordStore; memory: MemoryStore;
  event: (e: EventInput) => void; port: number; uiDir: string; worker?: WorkerDeps; runId: string;
  reader?: Reader; // stage 3c: GETs run on it, off the request path; without one (a :memory: db) they run inline
};
export type Dashboard = { handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>; oneTimeToken(): string };

const PREFIX = "/_commons";
const API = `${PREFIX}/api/v1`;
const COOKIE = "commons_session";
const BODY_LIMIT = 1024 * 1024;
const BUDGET_MS = 150;
const OVERVIEW_BUDGET_MS = 300;
// §10.5, on every response under /_commons/
const SECURITY = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2",
};

/** GETs answered on the main thread, not the reader. */
const MAIN_THREAD = new Set(["/memories/preview", "/estimate"]);

/** A route path ("/conversations/:id") as a matcher; routes without parameters are tried first, so "memories/preview" wins over "memories/:id". */
export function compile(routes: Route[]) {
  return routes
    .map((r) => {
      const names: string[] = [];
      const re = new RegExp(`^${r.path.replace(/[.]/g, "\\.").replace(/:(\w+)/g, (_, n: string) => (names.push(n), "([^/]+)"))}$`);
      return { route: r, re, names };
    })
    .sort((a, b) => a.names.length - b.names.length);
}

/** The JSON body, at most `limit` bytes; 413 over it, 400 when it does not parse; undefined for an empty body. */
export function readJson(req: IncomingMessage, limit = BODY_LIMIT): Promise<unknown> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    req.on("end", () => {
      if (size > limit) return fail(new ApiError(413, `body is over ${limit} bytes`));
      const text = Buffer.concat(chunks).toString();
      try {
        ok(text ? JSON.parse(text) : undefined);
      } catch {
        fail(new ApiError(400, "body is not valid JSON"));
      }
    });
    req.on("error", fail);
  });
}

/**
 * The dashboard under /_commons/ on the loopback listener (§10): Host pinned to 127.0.0.1:<port> or localhost:<port>, a one-time token
 * exchanged for an in-memory session cookie, POST only as JSON from the dashboard's own origin, security headers on every response.
 */
export function createDashboard(deps: DashboardDeps): Dashboard {
  const hosts = new Set([`127.0.0.1:${deps.port}`, `localhost:${deps.port}`]);
  const sessions = new Set<string>();
  const routes = compile([...readRoutes(deps), ...writeRoutes(deps)]);
  let token: Buffer | null = null; // sha256 of the one valid token
  const tokenFile = join(resolve(deps.config.data_dir), "dashboard.token");
  const dbFile = (deps.db.prepare("select file from pragma_database_list where name = 'main'").get() as { file: string }).file; // "" for :memory:
  const walBytes = () => statSync(`${dbFile}-wal`, { throwIfNoEntry: false })?.size ?? 0;

  /** A fresh one-time token, also written to data_dir/dashboard.token for `commons dashboard`; any earlier token stops working. */
  const oneTimeToken = () => {
    const t = randomBytes(24).toString("base64url");
    token = digest(t);
    try {
      writeFileSync(tokenFile, t, { mode: 0o600 }); // the profile directory's ACL on Windows (§10.2)
      chmodSync(tokenFile, 0o600); // the mode above applies only when the file is created
    } catch {
      // no data_dir yet: the token printed by serve still works
    }
    return t;
  };

  const send = (res: ServerResponse, status: number, headers: Record<string, string>, body: string | Buffer = "") => {
    res.writeHead(status, { ...SECURITY, ...headers });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, value: unknown) => send(res, status, { "content-type": "application/json", "cache-control": "no-store" }, JSON.stringify(value));
  const fail = (res: ServerResponse, status: number, message: string) => json(res, status, { error: message });

  const hasSession = (req: IncomingMessage) =>
    (req.headers.cookie ?? "").split(";").some((c) => {
      const [k, v] = c.trim().split("=");
      return k === COOKIE && !!v && sessions.has(v);
    });

  async function api(req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams): Promise<void> {
    const method = req.method === "POST" ? "POST" : req.method === "GET" ? "GET" : null;
    if (!method) return fail(res, 405, `${req.method} is not allowed`);
    if (method === "POST") {
      // CSRF: a write comes as JSON from the page the dashboard served, never from another origin or a form
      if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return fail(res, 403, "content-type must be application/json");
      if (req.headers.origin !== `http://${req.headers.host}`) return fail(res, 403, "origin is not the dashboard's");
    }
    if (!hasSession(req)) return fail(res, 401, "no dashboard session: open the URL commons serve printed");
    const sub = path.slice(API.length) || "/";
    let found: { route: Route; params: Record<string, string> } | undefined;
    for (const { route, re, names } of routes) {
      const m = route.method === method ? re.exec(sub) : null;
      if (m) {
        try {
          found = { route, params: Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1]!)])) };
        } catch {
          return fail(res, 400, "the path is not valid percent-encoding");
        }
        break;
      }
    }
    if (!found) return fail(res, 404, `no route ${method} ${sub}`);
    const start = performance.now();
    try {
      const body = method === "POST" ? await readJson(req) : undefined;
      // memories/preview writes its embedding row and calls a model, and estimate needs the write routes' deps: both stay here with the POSTs
      const out = deps.reader && method === "GET" && !MAIN_THREAD.has(found.route.path)
        ? await deps.reader.read(found.route.path, found.params, query.toString())
        : await found.route.handle(found.params, query, body);
      if (out instanceof Download)
        send(res, 200, { "content-type": out.contentType, "cache-control": "no-store", ...(out.filename ? { "content-disposition": `attachment; filename="${out.filename}"` } : {}) }, out.body);
      else json(res, 200, out);
    } catch (e) {
      if (e instanceof ApiError) fail(res, e.status, e.message);
      else {
        deps.event({ kind: "error", code: "dashboard.failed", owner: "commons", retry: "unknown", message: e instanceof Error ? e.message : String(e) });
        fail(res, 500, "unexpected failure");
      }
    } finally {
      // every API call is timed; over its budget it is also a slow_query (§11.1)
      const ms = Math.round(performance.now() - start);
      const code = `${method} ${found.route.path}`;
      const budget = found.route.path === "/overview" ? OVERVIEW_BUDGET_MS : BUDGET_MS;
      deps.event({ kind: "dashboard.timing", code, json: dbFile ? { ms, wal_bytes: walBytes() } : { ms } });
      if (ms > budget) deps.event({ kind: "dashboard.slow_query", code, json: { ms, budget } });
    }
  }

  function staticFile(res: ServerResponse, path: string): void {
    let rel: string;
    try {
      rel = decodeURIComponent(path.slice(PREFIX.length + 1)) || "index.html";
    } catch {
      return fail(res, 400, "bad path");
    }
    const root = resolve(deps.uiDir);
    const file = resolve(root, rel);
    if (!file.startsWith(root + sep)) return fail(res, 403, "outside the dashboard");
    try {
      if (!statSync(file).isFile()) return fail(res, 404, "not found"); // no directory listing
      // no-cache: the browser revalidates, so an updated ui/ never runs beside a stale module
      send(res, 200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" }, readFileSync(file));
    } catch {
      fail(res, 404, "not found");
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const [path = "", search = ""] = (req.url ?? "").split("?", 2);
    if (path !== PREFIX && !path.startsWith(`${PREFIX}/`)) return false;
    // DNS rebinding: a page on another name resolving to 127.0.0.1 sends its own Host
    if (!hosts.has(req.headers.host ?? "")) {
      fail(res, 403, "the dashboard answers only on 127.0.0.1 or localhost");
      return true;
    }
    const query = new URLSearchParams(search);
    if (path === API || path.startsWith(`${API}/`)) {
      await api(req, res, path, query);
      return true;
    }
    if (req.method !== "GET") {
      fail(res, 405, `${req.method} is not allowed`);
      return true;
    }
    if (path === PREFIX) {
      send(res, 308, { location: `${PREFIX}/` });
      return true;
    }
    const t = query.get("t");
    if (path === `${PREFIX}/` && t !== null) {
      if (!token || !timingSafeEqual(digest(t), token)) {
        fail(res, 401, "this dashboard link was used or is stale: run commons dashboard for a fresh one");
        return true;
      }
      const id = randomBytes(24).toString("base64url");
      sessions.add(id);
      oneTimeToken(); // used once: the file now holds the next one
      send(res, 303, { location: `${PREFIX}/`, "set-cookie": `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=${PREFIX}` });
      return true;
    }
    staticFile(res, path);
    return true;
  }

  return { handle, oneTimeToken };
}
