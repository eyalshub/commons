import { createServer as createHttpServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Catalog, type DiscoveredSource } from "../../src/catalog.ts";
import type { Config, ModelEntry, ToolsConfig } from "../../src/config.ts";
import { openDb } from "../../src/db.ts";
import { createDashboard, type Dashboard } from "../../src/dashboard/http.ts";
import { startReader, warmUp, type Reader } from "../../src/dashboard/reader.ts";
import { errorBody } from "../../src/errors.ts";
import { eventSink } from "../../src/events.ts";
import type { Cooldowns } from "../../src/fallback.ts";
import type { EmbedOf } from "../../src/memory/search.ts";
import { MemoryStore, type MemoryInput } from "../../src/memory/store.ts";
import type { WorkerDeps } from "../../src/memory/worker.ts";
import { ownSecrets } from "../../src/profiles.ts";
import { RecordStore, type TypedError } from "../../src/record.ts";
import { startRun } from "../../src/runs.ts";
import { createServer, type ServerDeps } from "../../src/server.ts";
import { createTools } from "../../src/tools/server.ts";
import type { Runner } from "../../src/tools/reach/reach.ts";
import type { Cookbook } from "../../src/tools/cookbook/cookbook.ts";
import { TurnTracker } from "../../src/turns.ts";
import { simulateCache, type FixtureLine } from "./replay.ts";

type Obj = Record<string, any>;
export type MockOptions = {
  hold?: (body: Obj) => Promise<void> | undefined; // awaited after the first streamed frame
  onRequest?: ServerDeps["onRequest"];
  frames?: (frames: string[]) => string[]; // rewrites a streamed answer's frames (M6: a frame Commons cannot parse)
  statusByModel?: Record<string, { status: number; headers?: Record<string, string> }>; // M7: this model answers that status instead of the line's; read per call
  reply?: (body: Obj) => { content?: unknown[]; delayMs?: number } | undefined; // M11: answers chosen by the request body (the classifier), after an optional delay
};

const JSON_HDR = { "content-type": "application/json" };
const codeFor = (status: number) => (status === 529 ? "overloaded_error" : status === 429 ? "rate_limit_error" : "api_error");
const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function anthropicFrames(model: string, content: Obj[], stopReason: string | null, usage: Obj): string[] {
  const message = { id: "msg_mock", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } };
  const frames = [sse("message_start", { type: "message_start", message })];
  content.forEach((block, index) => {
    const start = block.type === "tool_use" ? { ...block, input: {} } : { ...block, text: "" };
    frames.push(sse("content_block_start", { type: "content_block_start", index, content_block: start }));
    const delta = block.type === "tool_use" ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text };
    frames.push(sse("content_block_delta", { type: "content_block_delta", index, delta }));
    frames.push(sse("content_block_stop", { type: "content_block_stop", index }));
  });
  frames.push(sse("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }));
  frames.push(sse("message_stop", { type: "message_stop" }));
  return frames;
}

function openaiFrames(model: string, message: Obj, finishReason: string | null, usage: Obj, withUsage: boolean): string[] {
  const chunk = (choices: unknown[], extra: Obj = {}) =>
    `data: ${JSON.stringify({ id: "chatcmpl_mock", object: "chat.completion.chunk", created: 1760000000, model, choices, ...extra })}\n\n`;
  const frames = [chunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }])];
  if (typeof message.content === "string") frames.push(chunk([{ index: 0, delta: { content: message.content }, finish_reason: null }]));
  (message.tool_calls ?? []).forEach((t: Obj, index: number) => frames.push(chunk([{ index: 0, delta: { tool_calls: [{ index, ...t }] }, finish_reason: null }])));
  frames.push(chunk([{ index: 0, delta: {}, finish_reason: finishReason }]));
  if (withUsage) frames.push(chunk([], { usage }));
  frames.push("data: [DONE]\n\n");
  return frames;
}

const FINISH: Record<string, string> = { end_turn: "stop", tool_use: "tool_calls", max_tokens: "length" };

/** An OpenAI message built from Anthropic blocks, so an Anthropic fixture can answer a translated call: text joined, tool_use → tool_calls. */
function messageOf(blocks: Obj[]): Obj {
  const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
  const calls = blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input) } }));
  return { role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) };
}

/** A provider that answers each call from the next fixture line (the last line repeats), with a simulated prompt cache. */
export async function startMockUpstream(fixture: FixtureLine[], opts: MockOptions = {}): Promise<{ url: string; close(): Promise<void>; calls: Record<string, unknown>[] }> {
  const calls: Record<string, unknown>[] = [];
  const prev = new Map<string, Obj>(); // last body per model
  const server = createHttpServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const body: Obj = JSON.parse(raw);
      const line = fixture[Math.min(calls.length, fixture.length - 1)]!;
      const call: Obj = { url: req.url, headers: req.headers, raw, body, aborted: false, response: "" };
      calls.push(call);
      res.on("close", () => {
        if (!res.writableFinished) call.aborted = true;
      });
      const send = (s: string) => {
        call.response += s;
        res.write(s);
      };
      const openai = (req.url ?? "").includes("/chat/completions");
      const cache = simulateCache(prev.get(body.model), body);
      prev.set(body.model, body);
      const over = opts.statusByModel?.[body.model];
      const status = over?.status ?? line.response.status;
      if ((req.url ?? "").endsWith("/count_tokens") && status === 200) {
        res.writeHead(200, JSON_HDR);
        send(JSON.stringify({ input_tokens: cache.input + cache.cache_read + cache.cache_write }));
        return res.end();
      }
      const own = opts.reply?.(body);
      if (own?.delayMs) await new Promise((r) => setTimeout(r, own.delayMs));
      const content = own?.content ?? line.response.content;
      const blocks = openai && (content[0] as Obj | undefined)?.type !== undefined; // an Anthropic fixture line asked in OpenAI format
      const message: Obj = blocks ? messageOf(content as Obj[]) : ((content[0] as Obj) ?? {});
      const stopReason = blocks ? (FINISH[line.response.stopReason ?? ""] ?? line.response.stopReason) : line.response.stopReason;
      if (status !== 200) {
        res.writeHead(status, { ...JSON_HDR, ...over?.headers });
        send(errorBody(openai ? "openai" : "anthropic", status, codeFor(status), `mock upstream answered ${status}`));
        return res.end();
      }
      const output = line.response.usage.output ?? Math.ceil(JSON.stringify(content).length / 4);
      const usage = openai
        ? { prompt_tokens: cache.input + cache.cache_read + cache.cache_write, completion_tokens: output, prompt_tokens_details: { cached_tokens: cache.cache_read } }
        : { input_tokens: cache.input, cache_read_input_tokens: cache.cache_read, cache_creation_input_tokens: cache.cache_write, output_tokens: output };
      if (body.stream !== true) {
        res.writeHead(200, JSON_HDR);
        send(
          JSON.stringify(
            openai
              ? { id: "chatcmpl_mock", object: "chat.completion", created: 1760000000, model: body.model, choices: [{ index: 0, message, finish_reason: stopReason }], usage }
              : { id: "msg_mock", type: "message", role: "assistant", model: body.model, content, stop_reason: stopReason, stop_sequence: null, usage },
          ),
        );
        return res.end();
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const built = openai
        ? openaiFrames(body.model, message, stopReason, usage, body.stream_options?.include_usage === true)
        : anthropicFrames(body.model, content as Obj[], stopReason, usage);
      const frames = opts.frames?.(built) ?? built;
      send(frames[0]!);
      await opts.hold?.(body);
      for (const f of frames.slice(1)) send(f);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

export const PROVIDER_KEYS = { anthropic: "sk-ant-fake1", openai: "sk-oa-fake2" }; // obviously fake, under 18 chars

/** The real server on a random port, wired to a mock upstream, an in-memory db and a temp trajectories dir. */
export async function startCommons(
  fixture: FixtureLine[],
  opts: MockOptions & {
    maskSecrets?: boolean;
    memory?: { enabled: boolean; seed?: MemoryInput[]; embedOf?: EmbedOf };
    aliases?: Config["aliases"];
    models?: ModelEntry[]; // appended to the catalog
    db?: DatabaseSync; // a restart: reuse the previous run's database
    clients?: Config["clients"]; // M6 client profiles
    requireToken?: boolean;
    uiDir?: string; // M6: mount the dashboard as serve does, serving this directory
    worker?: WorkerDeps; // M6 stage 3b: the dashboard's reflection deps
    reader?: Reader; // M6 stage 3c: the dashboard's reader; by default a file db gets one, as serve does, and :memory: reads inline
    providers?: (mockUrl: string) => Config["providers"]; // M6.5: added to the two mock providers
    discovered?: DiscoveredSource; // M6.5: the catalog's discovered lists
    routing?: Config["routing"]; // M7: default { fallback: true }
    cooldowns?: Cooldowns; // M7: the test's own, pre-cooled
    hookWorker?: ServerDeps["worker"]; // M7 Task 8: the SessionEnd hook's worker handle (a fake in tests)
    tools?: Partial<ToolsConfig["reach"]>; // M7.5: merged over the defaults; enabled true mounts /tools as serve does
    runner?: Runner; // M7.5: the fake subprocess runner
    cookbook?: Cookbook | Error; // chef §5.3: mounts the cookbook tools as serve does with tools.cookbook.enabled
  } = {},
) {
  const mock = await startMockUpstream(fixture, opts);
  const dir = mkdtempSync(join(tmpdir(), "commons-test-"));
  const config: Config = {
    port: 0,
    data_dir: dir,
    providers: { anthropic: { kind: "anthropic", key: PROVIDER_KEYS.anthropic, url: mock.url }, openai: { kind: "openai", key: PROVIDER_KEYS.openai, url: `${mock.url}/v1` }, ...opts.providers?.(mock.url) },
    models: [
      { name: "claude-sonnet-4-5", provider: "anthropic", tier: "code", price: { in: 3, out: 15, cache_read: 0.3, cache_write: 3.75 } },
      { name: "claude-haiku-4-5", provider: "anthropic", tier: "fast", price: { in: 1, out: 5, cache_read: 0.1, cache_write: 1.25 } },
      { name: "gpt-5-codex", provider: "openai", tier: "code", price: { in: 1.25, out: 10, cache_read: 0.125 } },
      ...(opts.models ?? []),
    ],
    aliases: { sonnet: { model: "claude-sonnet-4-5" }, ...opts.aliases },
    defaults: { anthropic: "anthropic", openai: "openai" },
    memory: { enabled: opts.memory?.enabled ?? false, quiet_minutes: 15, judge_model: "claude-haiku-4-5", reflection_model: "claude-haiku-4-5", max_memories_per_pass: 5, inject_limit: 5, inject_budget_bytes: 32768, withheld_tools: [] },
    trajectory: { store_bodies: "full", mask_secrets: true },
    clients: opts.clients ?? {},
    require_token: opts.requireToken ?? false,
    timezone: "UTC",
    listen_extra: [],
    dashboard: { thresholds: {}, daily_spend_cap_usd: 1, storage_warn_gb: 10 },
    discovery: { refresh_hours: 6 },
    routing: opts.routing ?? { fallback: true },
    tools: { reach: { enabled: false, command: "agent-reach", timeout_s: 60, max_chars: 20000, concurrency: 4, ...opts.tools }, cookbook: { enabled: opts.cookbook !== undefined, db: "", max_chars: 20000 } }, measure: { tool_result_warn_chars: 30000, search_tools: ["search_web"], baselines_dir: "docs/notes/baselines", review_model: null, review_max_chars: 12000 },
  };
  const db = opts.db ?? openDb(":memory:");
  const trajectoriesDir = join(dir, "trajectories");
  const run = startRun(db, config, "serve", null);
  const store = new RecordStore(db, { runId: run.id, trajectoriesDir, storeBodies: "full", maskSecrets: opts.maskSecrets ?? true, ownSecrets: ownSecrets(config) });
  const logs: TypedError[] = [];
  const sink = eventSink(db, run.id, (t) => store.mask(t), { stderr: () => {} }); // the logs array is the stderr
  const memories = new MemoryStore(db, (t) => store.mask(t));
  const embedOf = opts.memory?.embedOf ?? null;
  for (const m of opts.memory?.seed ?? []) memories.insert(m, embedOf ? await embedOf(`${m.title}
${m.content}`) : null);
  const context = { db, store: memories, embedOf, limit: config.memory.inject_limit, budgetBytes: config.memory.inject_budget_bytes, timeoutMs: 300, today: () => "2026-10-21", timezone: config.timezone, log: (e: TypedError) => logs.push(e) };
  const deps: ServerDeps = { config, catalog: new Catalog(config, opts.discovered), runId: run.id, store, turns: new TurnTracker(store), context, log: (e, ids) => { logs.push(e); sink.log(e, ids); }, event: sink.event, onRequest: opts.onRequest, ...(opts.cooldowns ? { cooldowns: opts.cooldowns } : {}), ...(opts.hookWorker ? { worker: opts.hookWorker } : {}) };
  if (config.tools.reach.enabled || opts.cookbook) deps.tools = createTools({ config, event: sink.event, ...(opts.runner ? { run: opts.runner } : {}), ...(opts.cookbook ? { cookbook: opts.cookbook } : {}) });
  const server = createServer(deps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  let dashboard: Dashboard | undefined;
  const file = (db.prepare("select file from pragma_database_list where name = 'main'").get() as { file: string }).file;
  const reader = opts.reader ?? (opts.uiDir && file ? startReader(file, { config, catalog: deps.catalog }) : undefined);
  if (reader && opts.uiDir) warmUp(reader); // as serve does
  if (opts.uiDir)
    deps.dashboard = dashboard = createDashboard({
      config, catalog: deps.catalog, db, store, memory: memories, event: sink.event, port, uiDir: opts.uiDir, runId: run.id, ...(opts.worker ? { worker: opts.worker } : {}), ...(reader ? { reader } : {}),
    });
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    server,
    config,
    dashboard,
    mock,
    db,
    store,
    memories,
    logs,
    run,
    events: () => db.prepare("select * from events order by rowid").all() as Obj[],
    trajectoriesDir,
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await reader?.close();
      await mock.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
