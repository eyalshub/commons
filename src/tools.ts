import { execFile, type ExecFileException } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { Cookbook } from "./cookbook.ts";
import type { Config } from "./config.ts";
import { ApiError, parse } from "./dashboard/api.ts";
import { readJson } from "./dashboard/http.ts";
import type { EventInput } from "./events.ts";
import { matchProfile } from "./profiles.ts";

/**
 * The tool server (M7.5): three HTTP tools under /tools, each one `agent-reach` subprocess with an argument list, described by an OpenAPI
 * document the chat UIs register by URL. A client profile token is always required. Valid agent-reach JSON on stdout is a 200 whatever the exit code.
 */
export const TOOLS_PREFIX = "/tools";
export const REACH_HOSTS = ["github.com", "youtube.com", "youtu.be", "reddit.com", "redd.it", "v2ex.com", "bilibili.com"] as const;
export const SEARCH_CHANNELS = ["github", "youtube", "reddit", "bilibili"] as const;
export type RunResult = { stdout: string; stderr: string; code: number | null; timedOut: boolean };
/** Rejects only when the process could not be spawned or maxBuffer was exceeded; the message is the stderr head or the spawn error. */
export type Runner = (args: string[], timeoutMs: number) => Promise<RunResult>;
/** `cookbook`: the opened corpus, or the Error from opening it (enabled but missing: 503 per call, NOT found on the probe). */
export type ToolsDeps = { config: Config; event?: (e: EventInput) => void; run?: Runner; cookbook?: Cookbook | Error };
export type Tools = { handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>; probe(): Promise<string> };
type ReachTool = "reach_read" | "reach_search" | "reach_subtitle";
type CookbookTool = "dish_lookup" | "pantry_match" | "cookbook_read";
type Tool = ReachTool | CookbookTool;
const COOKBOOK_TOOLS: readonly string[] = ["dish_lookup", "pantry_match", "cookbook_read"];

const BODY_LIMIT = 64 * 1024;
const MAX_BUFFER = 4 * 1024 * 1024;
const ENV_KEYS = ["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "TEMP", "TMP"];
const HEADERS = { "content-type": "application/json", "cache-control": "no-store" };
const DEFAULT_LANG = "he,en,en-orig";

/** §7: execFile, never a shell; the env is the allowlist only, so no provider key reaches the child. */
export function execFileRunner(command: string): Runner {
  return (args, timeoutMs) =>
    new Promise((ok, fail) => {
      const env: Record<string, string> = { PYTHONUTF8: "1" }; // under a pipe on Windows, Python would otherwise write Hebrew in the ANSI code page
      for (const k of ENV_KEYS) if (process.env[k] !== undefined) env[k] = process.env[k]!;
      execFile(command, args, { timeout: timeoutMs, maxBuffer: MAX_BUFFER, windowsHide: true, env }, (err: ExecFileException | null, stdout, stderr) => {
        if (!err) return ok({ stdout, stderr, code: 0, timedOut: false });
        if (typeof err.code === "number") return ok({ stdout, stderr, code: err.code, timedOut: false }); // a non-zero exit
        if (err.killed && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return ok({ stdout, stderr, code: null, timedOut: true });
        fail(new Error(stderr.trim() || err.message));
      });
    });
}

const hostOk = (h: string) => REACH_HOSTS.some((d) => h === d || h.endsWith(`.${d}`));
const URL_FIELD = z.string().max(2048).superRefine((s, ctx) => {
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return ctx.addIssue({ code: "custom", message: "not a URL" });
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") ctx.addIssue({ code: "custom", message: "must be http or https" });
  else if (u.username || u.password) ctx.addIssue({ code: "custom", message: "must not carry credentials" });
  else if (!hostOk(u.hostname))
    ctx.addIssue({ code: "custom", message: `host ${u.hostname} is not a channel (${REACH_HOSTS.join(", ")}); read other pages with your own page fetch tool` });
}).transform((s) => new URL(s).href); // the normalized href goes to agent-reach: Python's parser must see the host Node checked (a raw backslash before @ reads differently)
const SCHEMAS = {
  reach_read: z.object({ url: URL_FIELD }),
  reach_search: z.object({
    channel: z.enum(SEARCH_CHANNELS),
    query: z.string().min(1).max(500).refine((q) => !q.startsWith("-"), "must not start with -"),
    limit: z.number().int().min(1).max(20).default(5),
  }),
  reach_subtitle: z.object({ url: URL_FIELD, lang: z.string().max(64).regex(/^[a-zA-Z][a-zA-Z-]*(,[a-zA-Z][a-zA-Z-]*)*$/, "comma-separated language codes").default(DEFAULT_LANG) }),
  dish_lookup: z.object({ dish: z.string().trim().min(1).max(200), limit: z.number().int().min(1).max(10).default(5) }),
  pantry_match: z.object({ ingredients: z.array(z.string().trim().min(1).max(60)).min(1).max(30), max_missing: z.number().int().min(0).max(5).default(2), limit: z.number().int().min(1).max(10).default(5) }),
  cookbook_read: z.object({ topic: z.string().trim().min(1).max(200) }),
};

/** The argument list of one call (§5); every value is one argv entry, so nothing is ever parsed by a shell. */
export function reachArgs(tool: ReachTool, input: Record<string, unknown>, timeoutS: number): string[] {
  const t = ["--timeout", String(timeoutS)];
  if (tool === "reach_read") return ["read", String(input.url), ...t];
  if (tool === "reach_search") return [String(input.channel), "search", String(input.query), "--limit", String(input.limit), ...t];
  return ["youtube", "subtitle", String(input.url), "--lang", String(input.lang), ...t];
}

/** Each items[].text cut to maxChars; `truncated: true` on the document when any was. */
export function truncateItems(doc: Record<string, unknown>, maxChars: number): Record<string, unknown> {
  if (!Array.isArray(doc.items)) return doc;
  let cut = false;
  const items = (doc.items as unknown[]).map((it) => {
    const text = (it as { text?: unknown } | null)?.text;
    if (typeof text !== "string" || text.length <= maxChars) return it;
    cut = true;
    return { ...(it as object), text: text.slice(0, maxChars) };
  });
  return cut ? { ...doc, items, truncated: true } : doc;
}

const URL_SCHEMA = { type: "string", format: "uri", maxLength: 2048, description: `An http(s) URL on one of: ${REACH_HOSTS.join(", ")} (subdomains included). Other sites are refused: use your own page-fetch tool for them.` };
/** The OpenAPI 3.1 document the UIs load; the operationId is the tool name they record (§5, §6). Lists only the mounted tools. */
export function openapiDocument(serverUrl: string, mounted: { reach: boolean; cookbook: boolean } = { reach: true, cookbook: false }): Record<string, unknown> {
  const op = (operationId: string, description: string, properties: Record<string, unknown>, required: string[], responseText?: string) => ({
    post: {
      operationId,
      summary: operationId,
      description,
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties, required } } } },
      responses: { "200": { description: responseText ?? "agent-reach's JSON: ok, channel, action, items[] (title, url, text), error {code, message, hint}; truncated: true when a text was cut", content: { "application/json": { schema: { type: "object" } } } } },
    },
  });
  return {
    openapi: "3.1.0",
    info: { title: "Commons tools", version: "1", description: [mounted.reach && "Read-only access to GitHub, YouTube, Reddit, V2EX and Bilibili through agent-reach. Not a web search: use web search for news and plain pages.", mounted.cookbook && "A local cookbook corpus (Food.com recipes, Wikibooks Cookbook pages) where every fact cites its source."].filter(Boolean).join(" ") },
    servers: [{ url: serverUrl }],
    paths: {
      ...(mounted.reach ? {
      "/reach_read": op(
        "reach_read",
        "Read one URL: a GitHub repo, issue or PR (with comments), a Reddit post and its thread, a YouTube video's description, a V2EX or Bilibili page. Not live news and not arbitrary websites: use web search or your page-fetch tool for those.",
        { url: URL_SCHEMA },
        ["url"],
      ),
      "/reach_search": op(
        "reach_search",
        "Search inside one channel: github (repos, issues, code), youtube (videos), reddit (posts), bilibili (videos). Not a web search: for news or general questions use web search.",
        {
          channel: { type: "string", enum: [...SEARCH_CHANNELS], description: "Where to search." },
          query: { type: "string", minLength: 1, maxLength: 500, description: "The search text. Must not start with -." },
          limit: { type: "integer", minimum: 1, maximum: 20, default: 5, description: "How many results." },
        },
        ["channel", "query"],
      ),
      "/reach_subtitle": op(
        "reach_subtitle",
        "Fetch a YouTube video's subtitles (transcript) as text, to summarise or quote what is said in the video. Needs a youtube.com or youtu.be URL.",
        {
          url: URL_SCHEMA,
          lang: { type: "string", maxLength: 64, default: DEFAULT_LANG, description: "Comma-separated language codes in order of preference, e.g. he,en,en-orig." },
        },
        ["url"],
      ),
      } : {}),
      ...(mounted.cookbook ? {
      "/dish_lookup": op(
        "dish_lookup",
        "Facts about one dish from 231k Food.com recipes: base ingredients by how many versions use them, improvements found in top-rated versions, and distinct versions with steps. English dish name. Every item cites its recipe URL; quote the cite.",
        {
          dish: { type: "string", minLength: 1, maxLength: 200, description: "The dish name in English, e.g. shakshuka." },
          limit: { type: "integer", minimum: 1, maximum: 10, default: 5, description: "How many distinct versions." },
        },
        ["dish"],
        COOKBOOK_RESPONSE,
      ),
      "/pantry_match": op(
        "pantry_match",
        "Recipes the user can cook from these ingredients (English), fewest missing first. Salt, pepper, water, oil, butter, sugar and flour count as at home. unknown_ingredients lists words the corpus never uses.",
        {
          ingredients: { type: "array", minItems: 1, maxItems: 30, items: { type: "string", minLength: 1, maxLength: 60 }, description: "What is at home, in English, one ingredient per item." },
          max_missing: { type: "integer", minimum: 0, maximum: 5, default: 2, description: "How many ingredients a recipe may need beyond these." },
          limit: { type: "integer", minimum: 1, maximum: 10, default: 5, description: "How many recipes." },
        },
        ["ingredients"],
        COOKBOOK_RESPONSE,
      ),
      "/cookbook_read": op(
        "cookbook_read",
        "A Wikibooks Cookbook page on a cooking technique or a cuisine (English), with its URL, revision and license (CC BY-SA 4.0: attribute Wikibooks).",
        { topic: { type: "string", minLength: 1, maxLength: 200, description: "A technique or cuisine in English, e.g. braising, cuisine of Italy." } },
        ["topic"],
        COOKBOOK_RESPONSE,
      ),
      } : {}),
    },
  };
}
const COOKBOOK_RESPONSE = "found: false when the corpus has nothing (say so; do not guess). Otherwise the facts, each with cite {source, url}, and corpus {imported_at, recipes, pages}.";

const TIMEOUT = Symbol("timeout");
/** `p`, or TIMEOUT once `ms` have passed; the timer never outlives the race. */
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  return new Promise((ok, fail) => {
    const t = setTimeout(() => ok(TIMEOUT), Math.max(ms, 0));
    p.then((v) => (clearTimeout(t), ok(v)), (e) => (clearTimeout(t), fail(e)));
  });
}

const parseDoc = (stdout: string): Record<string, unknown> | null => {
  try {
    const v: unknown = JSON.parse(stdout);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

export function createTools(deps: ToolsDeps): Tools {
  const { reach } = deps.config.tools;
  const run = deps.run ?? execFileRunner(reach.command);
  const event = deps.event ?? (() => {});
  // a FIFO semaphore `concurrency` wide (§7); a finished call hands its slot to the next waiter
  let active = 0;
  const queue: (() => void)[] = [];
  const acquire = () => new Promise<void>((r) => (active < reach.concurrency ? (active++, r()) : queue.push(r)));
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, HEADERS);
    res.end(JSON.stringify(body));
    return true;
  };

  const mounted = { reach: reach.enabled, cookbook: deps.cookbook !== undefined };

  /** One cookbook query: synchronous SQLite reads, so no slot or timeout; an unopenable corpus is 503. */
  function cookbookCall(tool: CookbookTool, input: Record<string, unknown>): { status: number; body: unknown } {
    const cb = deps.cookbook!;
    if (cb instanceof Error) return { status: 503, body: { error: cb.message } };
    try {
      const i = input as never;
      return { status: 200, body: tool === "dish_lookup" ? cb.dishLookup(i) : tool === "pantry_match" ? cb.pantryMatch(i) : cb.cookbookRead(i) };
    } catch (e) {
      return { status: 500, body: { error: (e instanceof Error ? e.message : String(e)).slice(0, 500) } };
    }
  }

  async function call(tool: ReachTool, input: Record<string, unknown>, client: string): Promise<{ status: number; body: unknown; reached: boolean; ok: boolean; exit: number | null }> {
    const timeoutMs = reach.timeout_s * 1000;
    const deadline = Date.now() + timeoutMs;
    const timeout = { status: 504, body: { error: `agent-reach did not answer within ${reach.timeout_s} s` }, ok: false, exit: null };
    // a waiter whose deadline passed gives the slot straight back, whichever of the grant and the deadline lands first
    let granted = false, late = false;
    const slot = acquire().then(() => ((granted = true), late && release()));
    if ((await within(slot, timeoutMs)) === TIMEOUT) {
      late = true;
      if (granted) release();
      return { ...timeout, reached: false };
    }
    try {
      const left = deadline - Date.now();
      if (left <= 0) return { ...timeout, reached: false }; // the slot came at the deadline: execFile would run with no timeout (0) or throw (negative)
      const out = await within(run(reachArgs(tool, input, reach.timeout_s), left), left);
      if (out === TIMEOUT || out.timedOut) return { ...timeout, reached: true };
      const doc = parseDoc(out.stdout);
      if (!doc) return { status: 502, body: { error: out.stderr.slice(0, 500) || "no JSON on stdout" }, reached: true, ok: false, exit: out.code };
      return { status: 200, body: truncateItems(doc, reach.max_chars), reached: true, ok: doc.ok === true, exit: out.code };
    } catch (e) {
      return { status: 502, body: { error: (e instanceof Error ? e.message : String(e)).slice(0, 500) }, reached: true, ok: false, exit: null };
    } finally {
      if (!late) release();
    }
  }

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
      const isCookbook = COOKBOOK_TOOLS.includes(tool);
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
        const out = cookbookCall(tool as CookbookTool, input);
        const found = out.status === 200 && (out.body as { found?: unknown }).found === true;
        event({ kind: "tool", code: "tools.cookbook", json: { tool, ms: Math.round(performance.now() - start), ok: out.status === 200, found, client: matched.name } });
        if (out.status !== 200) event({ kind: "error", code: "tools.failed", owner: "commons", retry: "unknown", message: `${tool}: ${(out.body as { error: string }).error}` });
        return json(res, out.status, out.body);
      }
      const out = await call(tool as ReachTool, input, matched.name);
      if (out.reached) event({ kind: "tool", code: "tools.reach", json: { tool, ms: Math.round(performance.now() - start), ok: out.ok, exit: out.exit, client: matched.name } });
      if (out.status !== 200) event({ kind: "error", code: "tools.failed", owner: "commons", retry: "unknown", message: `${tool}: ${(out.body as { error: string }).error}` });
      return json(res, out.status, out.body);
    },
    async probe() {
      const lines: string[] = [];
      if (reach.enabled || !deps.cookbook) lines.push(await reachProbe()); // without a cookbook, reach is what is mounted
      const cb = deps.cookbook;
      if (cb instanceof Error) lines.push(`tools: cookbook NOT found (${cb.message})`);
      else if (cb) {
        const i = cb.info();
        lines.push(`tools: cookbook ${i.recipes} recipes, ${i.pages} pages (imported ${i.imported_at.slice(0, 10)})`);
      }
      return lines.join("\n");
    },
  };

  async function reachProbe(): Promise<string> {
      try {
        const out = await run(["doctor"], 10_000);
        const version = (parseDoc(out.stdout)?.result as { version?: unknown } | undefined)?.version;
        if (typeof version === "string") return `tools: agent-reach ${version}`;
        return `tools: agent-reach NOT found (${out.stderr.slice(0, 200) || "no JSON from doctor"})`;
      } catch (e) {
        return `tools: agent-reach NOT found (${e instanceof Error ? e.message : String(e)})`;
      }
  }
}
