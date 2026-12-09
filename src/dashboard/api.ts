import { resolve } from "node:path";
import { z } from "zod";
import { BASELINE_NAME, listBaselines, readBaseline } from "../baseline.ts";
import { candidates } from "../benchmark.ts";
import { previewSearch } from "../context.ts";
import { exportAnnotations } from "../eval.ts";
import type { DashboardDeps } from "./http.ts";
import { metric, METRICS, share, splitPairs, toolsReport } from "./metrics.ts";
import { contextDeps, embedParts, spendRefusal } from "./own.ts";
import * as q from "./queries.ts";
import { rebuildForwarded } from "./rebuild.ts";
import { baselineModel, classifierTable, graderAgreement, hasLadder, jevSummary, ladderTable, recentDecisions, routeSavings } from "./routing.ts";
import { addDays, dayStart, spentTodayAll } from "./spend.ts";
import { sensorAlerts, sensorCounters } from "./sensors.ts";
import { todayIn } from "../time.ts";

export type Route = { method: "GET" | "POST"; path: string /* "/conversations/:id" */; handle(params: Record<string, string>, query: URLSearchParams, body: unknown): unknown };

/** A refusal with its HTTP status; the message names the field or the missing row. */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A non-JSON answer (a full body, the JSONL export): sent as is, as an attachment when `filename` is set. */
export class Download {
  readonly body: string;
  readonly contentType: string;
  readonly filename?: string;
  constructor(body: string, contentType: string, filename?: string) {
    this.body = body;
    this.contentType = contentType;
    if (filename) this.filename = filename;
  }
}

const validZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;
const tz = z.string().default("UTC").refine(validZone, "not an IANA time zone");
const range = z.enum(["1d", "7d", "30d"]).default("7d");
const limit = z.coerce.number().int().min(1).max(200).default(50);
const flag = z.enum(["0", "1", "true", "false"]).transform((v) => v === "1" || v === "true").optional();
const cursor = z.string().optional().transform((c, ctx) => {
  if (c === undefined) return undefined;
  const at = q.decodeCursor(c);
  if (!at) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "not a cursor this API returned" });
  return at ?? undefined;
});
/** A date (UTC day) or an instant; `end` turns a date into the next day's start, so `to` includes it. */
const when = (end: boolean) => z.string().refine((s) => DATE.test(s) || INSTANT.test(s), "a YYYY-MM-DD date or an ISO instant").transform((s) => (DATE.test(s) ? dayStart(end ? addDays(s, 1) : s, "UTC") : s)).optional();
const text = z.string().min(1).max(500).optional();
/** memories/preview's query; the estimate route reads the same fields. */
export const PREVIEW = z.object({ q: z.string().min(1).max(20_000), project: text });
/** The preview's one embedding: the request path's query, head and tail 1,000 characters (2,001 with the joint). */
export const previewParts = (deps: DashboardDeps, q: string) => embedParts(deps, Math.min(q.length, 2001));

/** zod over the query string or a JSON body (actions.ts); a failure is a 400 naming the field. */
export function parse<T extends z.ZodTypeAny>(schema: T, input: URLSearchParams | unknown): z.output<T> {
  const query = input instanceof URLSearchParams;
  const r = schema.safeParse(query ? Object.fromEntries(input) : (input ?? {}));
  if (!r.success) {
    const issue = r.error.issues[0]!;
    throw new ApiError(400, `${issue.path.join(".") || (query ? "query" : "body")}: ${issue.message}`);
  }
  return r.data;
}
const found = <T>(v: T | null, what: string): T => {
  if (v === null) throw new ApiError(404, `${what} not found`);
  return v;
};

/** Every GET of §9.2. Reads only; never writes state (memories/preview records its embedding call, §9.4). */
export function readRoutes(deps: DashboardDeps): Route[] {
  const get = (path: string, handle: Route["handle"]): Route => ({ method: "GET", path, handle });
  const db = () => deps.db;
  return [
    get("/overview", (_, query) => {
      const p = parse(z.object({ range, tz }), query);
      return q.overview(db(), deps.config, q.rangeWindow(p.range, p.tz));
    }),
    // memory Stage 1 §5: today's pipeline counters and the open alerts (the shell's banner)
    get("/sensors", () => ({ today: sensorCounters(db(), todayIn(deps.config.timezone), deps.config.timezone), alerts: sensorAlerts(db(), new Date()) })),
    get("/inbox", () => {
      const w = q.rangeWindow("7d", deps.config.timezone);
      const r = { from: w.from, to: w.to, tz: w.tz };
      const read = share(db()); // the warnings and the split pairs from the same rows
      return {
        ...q.inbox(db()),
        threshold_breaches: Object.keys(METRICS).flatMap((name) => {
          const v = metric(db(), name, r, undefined, deps.config.dashboard.thresholds, read, deps.config.measure);
          return v.warn ? [{ name, ...v }] : [];
        }),
        conversation_splits: read(splitPairs, w),
      };
    }),
    get("/conversations", (_, query) => {
      const p = parse(
        z.object({ client: text, profile: text, project: text, model: text, from: when(false), to: when(true), has_error: flag, has_flag: flag, min_cost: z.coerce.number().nonnegative().optional(), q: text, cursor, limit }),
        query,
      );
      return q.listConversations(db(), p);
    }),
    get("/conversations/:id", ({ id }, query) => {
      const p = parse(z.object({ cursor, limit }), query);
      if (p.cursor && !/^\d+$/.test(p.cursor.at)) throw new ApiError(400, "cursor: not a cursor this API returned");
      const detail = found(q.conversationDetail(db(), id!, { ...(p.cursor ? { after: Number(p.cursor.at) } : {}), limit: p.limit }), `conversation ${id}`);
      const route_decisions = db().prepare("select at, tier, model, decided_by, reason, confidence, family, rung from route_decisions where conversation_id = ? order by at, rowid").all(id!); // M11 §6.5
      return { ...detail, route_decisions };
    }),
    get("/requests/:id", ({ id }, query) => {
      const { full } = parse(z.object({ full: flag }), query);
      if (full) return new Download(found(q.requestBodies(db(), id!), `request ${id}`), "application/json", `${id}.json`);
      return found(q.requestDetail(db(), id!), `request ${id}`);
    }),
    get("/requests/:id/forwarded", ({ id }) => {
      if (q.blindArms(db()).has(id!)) throw new ApiError(409, q.BLIND_ARM);
      const out = rebuildForwarded(db(), deps.catalog, id!);
      if (out.ok) return out.body;
      throw new ApiError(out.reason.endsWith("not found") ? 404 : 409, out.reason);
    }),
    get("/memories", (_, query) => {
      const p = parse(
        z.object({
          project: text, global: flag, unassigned: flag, state: z.enum(["active", "scheduled", "superseded"]).optional(), kind: z.enum(["fact", "preference", "procedure", "contact"]).optional(),
          source: z.enum(["cli", "dashboard", "correction", "reflection", "maintenance"]).optional(), q: text, cursor, limit,
        }),
        query,
      );
      if ([p.project !== undefined, p.global, p.unassigned].filter(Boolean).length > 1) throw new ApiError(400, "project: give one of project, global, unassigned");
      return q.listMemories(db(), p);
    }),
    // §9.4: the request path's search on typed text; with an embedder its call is an own call in cv_dashboard, under the spend cap
    get("/memories/preview", async (_, query) => {
      const p = parse(PREVIEW, query);
      const ctx = contextDeps(deps);
      const why = spendRefusal(deps, previewParts(deps, p.q));
      if (why) throw new ApiError(409, why);
      try {
        const hits = await previewSearch(ctx, { text: p.q, project: p.project ?? null });
        return { items: hits.map(({ embedding, belowFloor, ...h }) => ({ ...h, has_embedding: embedding !== null, injected: !belowFloor })) };
      } catch (err) {
        if ((err as { code?: string }).code === "context.timeout") throw new ApiError(504, (err as Error).message);
        throw err;
      }
    }),
    get("/memories/:id", ({ id }) => found(q.memoryDetail(db(), id!), `memory ${id}`)),
    get("/reflection/runs", (_, query) => q.listReflectionRuns(db(), parse(z.object({ failure: z.enum(["parse", "save", "call", "partial", "none"]).optional(), cursor, limit }), query))),
    get("/reflection/runs/:id", ({ id }) => found(q.reflectionRunDetail(db(), id!), `reflection run ${id}`)),
    get("/reflection/status", () => q.reflectionStatus(db())),
    get("/cost", (_, query) => {
      const p = parse(z.object({ range, tz, group: z.enum(["day", "model", "provider", "profile", "project", "purpose"]).default("day") }), query);
      const w = q.rangeWindow(p.range, p.tz);
      // routing ladder §6.6: the routing detail lives on /routing; Cost keeps one linked line
      return { ...q.cost(db(), w, p.group), saved_usd: routeSavings(db(), w, baselineModel(deps.config, deps.catalog)).saved_usd };
    }),
    get("/routing", (_, query) => {
      const p = parse(z.object({ range, tz }), query);
      const w = q.rangeWindow(p.range, p.tz);
      const cap = deps.config.routing.daily_cap_usd ?? null;
      const spent = cap === null ? 0 : spentTodayAll(db(), deps.config.timezone);
      const ladder = hasLadder(db());
      return {
        // M11 §6.5 savings and cap; once ladder rows exist its tier/regret groups leave ladder chats to the ladder table
        savings: routeSavings(db(), w, baselineModel(deps.config, deps.catalog), ladder),
        cap: { cap_usd: cap, spent_today_usd: spent, over: cap !== null && spent >= cap },
        ladder: ladder ? ladderTable(db(), w, deps.config.routing.lambda ?? 10) : [],
        classifier: ladder ? classifierTable(db(), w) : [],
        agreement: ladder ? graderAgreement(db(), w) : null,
        recent: ladder ? recentDecisions(db()) : [],
        jev: jevSummary(db(), w), // Jev router §9; null without judgments in the window
      };
    }),
    get("/models", (_, query) => {
      const p = parse(z.object({ range: z.enum(["1d", "7d", "30d"]).default("30d"), tz }), query);
      return q.models(db(), deps.config, q.rangeWindow(p.range, p.tz));
    }),
    get("/compare/groups/:id", ({ id }) => found(q.compareGroup(db(), id!), `compare group ${id}`)),
    get("/errors", (_, query) => {
      const p = parse(z.object({ range, tz }), query);
      return q.errors(db(), q.rangeWindow(p.range, p.tz));
    }),
    get("/annotations", (_, query) =>
      q.listAnnotations(db(), parse(z.object({ id: text, status: z.enum(["open", "resolved", "wont_fix"]).optional(), label: text, target_kind: text, cursor, limit }), query)),
    ),
    get("/annotations/export.jsonl", (_, query) => {
      const p = parse(z.object({ status: z.enum(["open", "resolved", "wont_fix"]).optional(), label: text }), query);
      return new Download(exportAnnotations(db(), p), "application/x-ndjson", "annotations.jsonl");
    }),
    get("/eval/runs", () => q.evalRuns(db())),
    get("/eval/runs/:id", ({ id }) => found(q.evalRun(db(), id!), `eval run ${id}`)),
    get("/settings", (_, query) => {
      const { sizes } = parse(z.object({ sizes: flag }), query);
      const w = q.rangeWindow("30d", deps.config.timezone);
      return { ...q.settings(db(), deps.config, sizes), dashboard_api_ms_p95: metric(db(), "dashboard_api_ms_p95", { from: w.from, to: w.to, tz: w.tz }) };
    }),
    // M10.6 §6.2: benchmark candidates, free: ids, reason codes and numbers only
    get("/benchmark/candidates", (_, query) => {
      const p = parse(z.object({ range, tz, top: z.coerce.number().int().min(1).max(100).default(20) }), query);
      const w = q.rangeWindow(p.range, p.tz);
      return { items: candidates(db(), { from: w.from, to: w.to, tz: p.tz }, p.top, deps.config.measure) };
    }),
    // M10.6 §7: baseline files from measure.baselines_dir, by name only (no path from the client)
    get("/baselines", () => ({ items: listBaselines(resolve(deps.config.measure.baselines_dir)) })),
    get("/baselines/:name", ({ name }) => {
      if (!BASELINE_NAME.test(name!)) throw new ApiError(400, "name: not a baseline file name (YYYY-MM-DD-<label>.json)");
      return found(readBaseline(resolve(deps.config.measure.baselines_dir), name!), `baseline ${name}`);
    }),
    get("/tools", (_, query) => {
      const p = parse(z.object({ range, tz }), query);
      const w = q.rangeWindow(p.range, p.tz);
      return toolsReport(db(), { from: w.from, to: w.to, tz: w.tz }, deps.config.measure);
    }),
    get("/metrics", (_, query) => {
      const p = parse(
        z.object({
          names: z.string().optional().transform((s, ctx) => {
            const names = s ? s.split(",").filter(Boolean) : Object.keys(METRICS);
            for (const n of names) if (!METRICS[n]) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `unknown metric ${n}` });
            return names;
          }),
          range, tz, group: z.enum(["version", "config", "profile", "model", "project"]).optional(),
        }),
        query,
      );
      const w = q.rangeWindow(p.range, p.tz);
      const r = { from: w.from, to: w.to, tz: w.tz };
      const read = share(db()); // one read per row source and window for all the names
      return { range: r, group: p.group ?? null, metrics: Object.fromEntries(p.names.map((n) => [n, metric(db(), n, r, p.group, deps.config.dashboard.thresholds, read, deps.config.measure)])) };
    }),
  ];
}
