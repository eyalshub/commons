import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "../config.ts";
import { ApiError, parse } from "../dashboard/api.ts";
import { readJson } from "../dashboard/http.ts";
import type { EventInput } from "../events.ts";
import { matchProfile } from "../profiles.ts";
import type { Cookbook } from "./cookbook/cookbook.ts";
import { COOKBOOK_DESCRIPTION, COOKBOOK_SCHEMAS, COOKBOOK_TOOLS, cookbookCall, cookbookPaths, cookbookProbe, type CookbookTool } from "./cookbook/schema.ts";
import { createReach, execFileRunner, REACH_DESCRIPTION, REACH_SCHEMAS, reachPaths, type ReachTool, type Runner } from "./reach/reach.ts";

/**
 * The tool server (M7.5): HTTP tools under /tools, described by an OpenAPI document the chat UIs register by URL. A client profile token
 * is always required. Each tool family lives in its own folder (reach/, cookbook/); this file routes, authenticates and records events.
 */
export const TOOLS_PREFIX = "/tools";
/** `cookbook`: the opened corpus, or the Error from opening it (enabled but missing: 503 per call, NOT found on the probe). */
export type ToolsDeps = { config: Config; event?: (e: EventInput) => void; run?: Runner; cookbook?: Cookbook | Error };
export type Tools = { handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>; probe(): Promise<string> };
type Tool = ReachTool | CookbookTool;

const BODY_LIMIT = 64 * 1024;
const HEADERS = { "content-type": "application/json", "cache-control": "no-store" };
const SCHEMAS = { ...REACH_SCHEMAS, ...COOKBOOK_SCHEMAS };
const isCookbookTool = (t: string): t is CookbookTool => (COOKBOOK_TOOLS as readonly string[]).includes(t);

/** The OpenAPI 3.1 document the UIs load; the operationId is the tool name they record (§5, §6). Lists only the mounted tools. */
export function openapiDocument(serverUrl: string, mounted: { reach: boolean; cookbook: boolean } = { reach: true, cookbook: false }): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: { title: "Commons tools", version: "1", description: [mounted.reach && REACH_DESCRIPTION, mounted.cookbook && COOKBOOK_DESCRIPTION].filter(Boolean).join(" ") },
    servers: [{ url: serverUrl }],
    paths: { ...(mounted.reach ? reachPaths() : {}), ...(mounted.cookbook ? cookbookPaths() : {}) },
  };
}

export function createTools(deps: ToolsDeps): Tools {
  const { reach } = deps.config.tools;
  const reacher = createReach(reach, deps.run ?? execFileRunner(reach.command));
  const event = deps.event ?? (() => {});
  const mounted = { reach: reach.enabled, cookbook: deps.cookbook !== undefined };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, HEADERS);
    res.end(JSON.stringify(body));
    return true;
  };

  return {
    async handle(req, res) {
      const path = (req.url ?? "").split("?")[0]!;
      if (path !== TOOLS_PREFIX && !path.startsWith(`${TOOLS_PREFIX}/`)) return false;
      const matched = matchProfile(deps.config, req.headers); // always, whatever require_token says (§6): containers reach this port
      if (!matched) {
        event({ kind: "auth", code: "tools.auth", owner: "client", message: `no client profile matches the token of ${req.method} ${path}` });
        return json(res, 401, { error: "a client profile token is required" });
      }
      if (req.method === "GET" && path === `${TOOLS_PREFIX}/openapi.json`) return json(res, 200, openapiDocument(`http://${req.headers.host}${TOOLS_PREFIX}`, mounted));
      const tool = path.slice(TOOLS_PREFIX.length + 1) as Tool;
      const isCookbook = isCookbookTool(tool);
      if (req.method !== "POST" || !Object.hasOwn(SCHEMAS, tool) || !(isCookbook ? mounted.cookbook : mounted.reach)) return json(res, 404, { error: `no tool at ${req.method} ${path}` });
      let input: Record<string, unknown>;
      try {
        input = parse(SCHEMAS[tool], await readJson(req, BODY_LIMIT));
      } catch (e) {
        if (e instanceof ApiError) return json(res, e.status, { error: e.message });
        throw e;
      }
      const start = performance.now();
      if (isCookbook) {
        const out = cookbookCall(deps.cookbook!, tool, input);
        const found = out.status === 200 && (out.body as { found?: unknown }).found === true;
        event({ kind: "tool", code: "tools.cookbook", json: { tool, ms: Math.round(performance.now() - start), ok: out.status === 200, found, client: matched.name } });
        if (out.status !== 200) event({ kind: "error", code: "tools.failed", owner: "commons", retry: "unknown", message: `${tool}: ${(out.body as { error: string }).error}` });
        return json(res, out.status, out.body);
      }
      const out = await reacher.call(tool, input);
      if (out.reached) event({ kind: "tool", code: "tools.reach", json: { tool, ms: Math.round(performance.now() - start), ok: out.ok, exit: out.exit, client: matched.name } });
      if (out.status !== 200) event({ kind: "error", code: "tools.failed", owner: "commons", retry: "unknown", message: `${tool}: ${(out.body as { error: string }).error}` });
      return json(res, out.status, out.body);
    },
    async probe() {
      const lines: string[] = [];
      if (reach.enabled || !deps.cookbook) lines.push(await reacher.probe()); // without a cookbook, reach is what is mounted
      const cb = cookbookProbe(deps.cookbook);
      if (cb) lines.push(cb);
      return lines.join("\n");
    },
  };
}
