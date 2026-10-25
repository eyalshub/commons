import { DatabaseSync } from "node:sqlite";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { Catalog } from "../catalog.ts";
import { Discovery } from "../discovery.ts";
import type { Config } from "../config.ts";
import { ApiError, Download, readRoutes } from "./api.ts";
import type { DashboardDeps } from "./http.ts";
import { keepHours } from "./queries.ts";

/** The dashboard's GET routes answered off serve's event loop (§4 anti-goal: the dashboard never slows model calls). */
export type Reader = { read(route: string, params: Record<string, string>, query: string): Promise<unknown>; close(): Promise<void> };

type Ask = { id: number; route: string; params: Record<string, string>; query: string };
type Answer = { id: number } & (
  | { value: unknown } | { download: { body: string; contentType: string; filename?: string } } | { status: number; message: string } | { failure: string }
);

/** The worker's heap cap: the kept hours are ~260 MB at §11.1 scale; over the cap the worker dies (503, a new one next read), never serve. */
export const READER_HEAP_MB = 512;

/**
 * A worker_threads worker with its own read-only connection (WAL: it reads while serve writes) runs `readRoutes`. A refusal comes back as the
 * same ApiError, any other throw as an Error with its message; a worker that dies fails what it held with 503, and the next read starts a new one.
 */
export function startReader(dbPath: string, deps: { config: Config; catalog: Catalog }, heapMb = READER_HEAP_MB): Reader {
  const pending = new Map<number, { ok(v: unknown): void; fail(e: Error): void }>();
  let worker: Worker | null = null;
  let next = 0;
  let closed = false;
  const stop = (w: Worker, why: string) => {
    if (worker !== w) return;
    worker = null;
    for (const p of pending.values()) p.fail(new ApiError(503, `the dashboard reader stopped: ${why}`));
    pending.clear();
  };
  const spawn = () => {
    // the Catalog is rebuilt from the config there: a class instance does not cross postMessage
    const w = new Worker(new URL(import.meta.url), { workerData: { commonsReader: dbPath, config: deps.config }, resourceLimits: { maxOldGenerationSizeMb: heapMb } });
    w.unref(); // a pending HTTP request keeps serve alive, never the reader
    w.on("message", (a: Answer) => {
      const p = pending.get(a.id);
      if (!p) return;
      pending.delete(a.id);
      if ("value" in a) p.ok(a.value);
      else if ("download" in a) p.ok(new Download(a.download.body, a.download.contentType, a.download.filename));
      else if ("status" in a) p.fail(new ApiError(a.status, a.message));
      else p.fail(new Error(a.failure));
    });
    w.on("error", (e) => stop(w, e.message));
    w.on("exit", (code) => stop(w, `exit code ${code}`));
    return w;
  };
  return {
    read(route, params, query) {
      if (closed) return Promise.reject(new ApiError(503, "the dashboard reader is closed"));
      const w = (worker ??= spawn());
      const id = next++;
      return new Promise((ok, fail) => {
        pending.set(id, { ok, fail });
        w.postMessage({ id, route, params, query } satisfies Ask);
      });
    },
    async close() {
      closed = true;
      const w = worker;
      if (w) stop(w, "closed");
      await w?.terminate();
    },
  };
}

/** At serve start: the routes a dashboard opens on, read once on the worker, so their cold first call (seconds on a large database) is not the user's. */
export function warmUp(reader: Reader): void {
  for (const [route, query] of [["/overview", "range=30d"], ["/inbox", ""]] as const) reader.read(route, {}, query).catch(() => {}); // a failure shows on the real call
}

if (!isMainThread && workerData?.commonsReader) {
  const db = new DatabaseSync(workerData.commonsReader as string, { readOnly: true });
  // a 64 MB page cache (SQLite's default is 2 MB): the joins of a window read (request_meta, conversations) then stay in memory between calls
  db.exec("pragma busy_timeout = 5000; pragma cache_size = -65536");
  keepHours(db); // window reads keep closed hours in memory (queries.ts)
  const config = workerData.config as Config;
  // only db, config and catalog are read by the GET routes the reader answers (memories/preview stays on the main thread)
  // the cached lists as of this worker's start; shortcut: a refresh in serve reaches the reader only when the worker restarts, watch it if estimates drift
  const discovery = new Discovery(config);
  discovery.load();
  const routes = new Map(readRoutes({ config, catalog: new Catalog(config, discovery), db } as DashboardDeps).map((r) => [r.path, r]));
  parentPort!.on("message", async ({ id, route, params, query }: Ask) => {
    let answer: Answer;
    try {
      const r = routes.get(route);
      if (!r) throw new ApiError(404, `no route GET ${route}`);
      const out = await r.handle(params, new URLSearchParams(query), undefined);
      answer = out instanceof Download ? { id, download: { body: out.body, contentType: out.contentType, ...(out.filename ? { filename: out.filename } : {}) } } : { id, value: out };
    } catch (e) {
      answer = e instanceof ApiError ? { id, status: e.status, message: e.message } : { id, failure: e instanceof Error ? e.message : String(e) };
    }
    parentPort!.postMessage(answer);
  });
}
