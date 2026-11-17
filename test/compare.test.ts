import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { Catalog } from "../src/catalog.ts";
import { CompareError, type CompareResult, renderCompareTable, runCompare } from "../src/compare.ts";
import type { Config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { COMMONS_CONVERSATION } from "../src/llm.ts";
import { RecordStore, type RequestRow } from "../src/record.ts";
import { TurnTracker } from "../src/turns.ts";

type Obj = Record<string, any>;
const KEYS = { anthropic: "sk-ant-compare-key-1", openai: "sk-oa-compare-key-2" };
const JSON_HDR = { "content-type": "application/json" };
const SECRET = "TOKEN=supersecretvalue123456";

let server: Server;
let url = "";
const calls: { url: string; body: Obj }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body: Obj = JSON.parse(raw);
      calls.push({ url: req.url!, body });
      if (String(body.model).startsWith("fail")) {
        res.writeHead(500, JSON_HDR);
        return res.end(JSON.stringify({ error: { message: "boom" } }));
      }
      res.writeHead(200, JSON_HDR);
      const or = req.url!.startsWith("/openrouter.ai/") ? { provider: "DeepInfra", cost: 0.00042 } : {};
      if (req.url!.endsWith("/chat/completions"))
        return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: `oa ${body.model}` }, finish_reason: "stop" }], ...(or.provider ? { provider: or.provider } : {}), usage: { prompt_tokens: 12, completion_tokens: 3, ...(or.cost ? { cost: or.cost } : {}) } }));
      res.end(JSON.stringify({ content: [{ type: "text", text: `an ${body.model}` }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  calls.length = 0;
});

function config(): Config {
  return {
    port: 0,
    data_dir: ".",
    providers: {
      anthropic: { kind: "anthropic", key: KEYS.anthropic, url },
      openai: { kind: "openai", key: KEYS.openai, url: `${url}/v1` },
      openrouter: { kind: "openai", key: KEYS.openai, url: `${url}/openrouter.ai/api/v1` },
    },
    models: [
      { name: "claude-haiku-4-5", provider: "anthropic", tier: "fast", price: { in: 1, out: 5, cache_read: 0.1, cache_write: 1.25 } },
      { name: "claude-sonnet-4-5", provider: "anthropic", tier: "balanced", price: { in: 3, out: 15, cache_read: 0.3, cache_write: 3.75 } },
      { name: "gpt-5-mini", provider: "openai", tier: "fast", price: { in: 1, out: 5 } },
      { name: "fail-model", provider: "openai", tier: "fast" },
      { name: "openai/gpt-5-mini", provider: "openrouter", tier: "fast" },
    ],
    aliases: {},
    defaults: { anthropic: "anthropic", openai: "openai" },
    memory: { enabled: false, quiet_minutes: 15, judge_model: "claude-haiku-4-5", reflection_model: "claude-haiku-4-5", max_memories_per_pass: 5, inject_limit: 5, inject_budget_bytes: 32768, withheld_tools: [] },
    trajectory: { store_bodies: "full", mask_secrets: true },
    clients: {}, require_token: false, timezone: "UTC", listen_extra: [], dashboard: { thresholds: {}, daily_spend_cap_usd: 1, storage_warn_gb: 10 }, discovery: { refresh_hours: 6 }, routing: { fallback: true }, tools: { reach: { enabled: false, command: "agent-reach", timeout_s: 60, max_chars: 20000, concurrency: 4 }, cookbook: { enabled: false, db: "", max_chars: 20000 } }, measure: { tool_result_warn_chars: 30000, search_tools: ["search_web"], baselines_dir: "docs/notes/baselines", review_model: null, review_max_chars: 12000 },
  };
}

const CONV = "cv_client_conversation";

function setup() {
  const db = openDb(":memory:");
  const store = new RecordStore(db, { trajectoriesDir: join(mkdtempSync(join(tmpdir(), "commons-cmp-")), "trajectories"), storeBodies: "full", maskSecrets: true, ownSecrets: Object.values(KEYS) });
  const deps = { catalog: new Catalog(config()), store, log: () => {}, timeoutMs: 2000 };
  return { db, store, deps };
}

/** One client request on CONV, recorded as the server would (turn applied), with a secret and stream flags in the body. */
function record(store: RecordStore, endpoint: "messages" | "chat_completions" | "count_tokens" = "messages") {
  const content = `deploy with ${SECRET}`;
  const body =
    endpoint === "chat_completions"
      ? { model: "gpt-5-mini", stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content }] }
      : { model: "claude-sonnet-4-5", max_tokens: 100, stream: true, messages: [{ role: "user", content }] };
  const w = store.write({
    identity: { conversationId: CONV, conversationKey: "k", client: "claude_code" },
    at: "2026-10-21T10:00:00.000Z", endpoint, origin: "client", requestedModel: body.model, servedModel: body.model, servedProvider: "anthropic",
    stream: true, requestBody: body, responseBody: null, delta: { kind: "user_text", text: content },
    usage: { input: 5, output: 1, cache_read: 0, cache_write: 0 }, costUsd: null, firstByteMs: 1, durationMs: 2, stopReason: "end_turn", error: null,
  });
  new TurnTracker(store).apply(CONV, w.requestId, w.seq, { kind: "user_text", text: content }, { text: "ok", toolCalls: [], stopReason: "end_turn" });
  return w.requestId;
}

const groupRows = (store: RecordStore, group: string) => store.db.prepare("select * from requests where compare_group = ? order by seq").all(group) as RequestRow[];
const compareRows = (store: RecordStore) => store.db.prepare("select count(*) as n from requests where origin = 'commons'").get() as { n: number };

test("--request: each model gets the stored masked body (no raw secret, no stream, no stream_options); rows origin commons, purpose compare, one compare_group, conversation of the request", async () => {
  const { store, deps } = setup();
  const anthropicId = record(store);
  const r = await runCompare(deps, { models: ["claude-haiku-4-5", "claude-sonnet-4-5"], source: { requestId: anthropicId } });
  expect(r.group).toMatch(/^cmp_[0-9a-f]{16}$/);
  expect(r.conversationId).toBe(CONV);
  expect(calls.map((c) => c.body.model).sort()).toEqual(["claude-haiku-4-5", "claude-sonnet-4-5"]);
  for (const c of calls) {
    expect(JSON.stringify(c.body)).not.toContain("supersecretvalue123456");
    expect(JSON.stringify(c.body)).toContain("TOKEN=");
    expect(c.body).not.toHaveProperty("stream");
    expect(c.body.max_tokens).toBe(100);
  }
  const rows = groupRows(store, r.group);
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(row).toMatchObject({ origin: "commons", purpose: "compare", conversation_id: CONV, turn_id: null, compare_group: r.group });

  const oaId = record(store, "chat_completions");
  calls.length = 0;
  const r2 = await runCompare(deps, { models: ["gpt-5-mini"], source: { requestId: oaId } });
  expect(calls[0]!.body).not.toHaveProperty("stream");
  expect(calls[0]!.body).not.toHaveProperty("stream_options");
  expect(JSON.stringify(calls[0]!.body)).not.toContain("supersecretvalue123456");
  expect(r2.lines[0]!.answer).toBe("oa gpt-5-mini");
});

test("--request: no turn changes and no TurnTracker effect; the conversation's client rows are untouched", async () => {
  const { store, deps } = setup();
  const id = record(store);
  const before = store.requests(CONV);
  const turns = store.conversation(CONV)!.turn_count;
  await runCompare(deps, { models: ["claude-haiku-4-5"], source: { requestId: id } });
  const after = store.requests(CONV);
  expect(after.filter((r) => r.origin === "client")).toEqual(before);
  expect(store.conversation(CONV)).toMatchObject({ turn_count: turns, client: "claude_code" });
  expect(after.filter((r) => r.origin === "commons").map((r) => r.turn_id)).toEqual([null]);
});

test("prompt: rows under cv_commons; anthropic and openai bodies carry the prompt as the only user message and no system", async () => {
  const { store, deps } = setup();
  const r = await runCompare(deps, { models: ["claude-haiku-4-5", "gpt-5-mini"], source: { prompt: "say hi" } });
  expect(r.conversationId).toBe(COMMONS_CONVERSATION);
  const user = [{ role: "user", content: "say hi" }];
  expect(calls.find((c) => c.url === "/v1/messages")!.body).toEqual({ model: "claude-haiku-4-5", max_tokens: 1024, messages: user });
  expect(calls.find((c) => c.url === "/v1/chat/completions")!.body).toEqual({ model: "gpt-5-mini", max_tokens: 1024, messages: user });
  expect(groupRows(store, r.group).map((x) => x.conversation_id)).toEqual([COMMONS_CONVERSATION, COMMONS_CONVERSATION]);
  expect(r.lines.map((l) => l.answer)).toEqual(["an claude-haiku-4-5", "oa gpt-5-mini"]);
});

test("one model failing (500) gives an error line; the others still answer; the group has a row per model", async () => {
  const { store, deps } = setup();
  const r = await runCompare(deps, { models: ["fail-model", "gpt-5-mini"], source: { prompt: "hi" } });
  expect(r.lines[0]).toMatchObject({ model: "fail-model", answer: "", error: "upstream.http_500", cost: null });
  expect(r.lines[1]).toMatchObject({ model: "gpt-5-mini", answer: "oa gpt-5-mini", error: null });
  expect(groupRows(store, r.group)).toHaveLength(2);
});

test("compare --request on a messages row with one anthropic-kind and one openai-kind model: both answer, one compare_group", async () => {
  const { store, deps } = setup();
  const id = record(store);
  const r = await runCompare(deps, { models: ["claude-haiku-4-5", "gpt-5-mini"], source: { requestId: id } });
  expect(r.lines.map((l) => [l.model, l.answer, l.error])).toEqual([["claude-haiku-4-5", "an claude-haiku-4-5", null], ["gpt-5-mini", "oa gpt-5-mini", null]]);
  expect(calls.find((c) => c.url.endsWith("/chat/completions"))!.body).toMatchObject({ model: "gpt-5-mini", messages: [{ role: "user", content: expect.stringContaining("deploy with") }] });
  expect(groupRows(store, r.group).map((x) => x.endpoint).sort()).toEqual(["chat_completions", "messages"]);
});

test("compare --request on a chat_completions row with an anthropic-kind model → CompareError, no row", async () => {
  const { store, deps } = setup();
  const id = record(store, "chat_completions");
  const p = runCompare(deps, { models: ["claude-haiku-4-5", "gpt-5-mini", "claude-sonnet-4-5"], source: { requestId: id } });
  await expect(p).rejects.toBeInstanceOf(CompareError);
  await expect(p).rejects.toThrow("claude-haiku-4-5, claude-sonnet-4-5: served by an anthropic provider; OpenAI bodies are not translated");
  expect(calls).toHaveLength(0);
  expect(compareRows(store).n).toBe(0);
});

test("unknown request, count_tokens row, request_json NULL → CompareError with the pinned messages, no row", async () => {
  const { store, deps } = setup();
  const models = ["claude-haiku-4-5"];
  await expect(runCompare(deps, { models, source: { requestId: "rq_nope" } })).rejects.toThrow("request rq_nope not found");
  const ct = record(store, "count_tokens");
  await expect(runCompare(deps, { models, source: { requestId: ct } })).rejects.toThrow(`request ${ct} is not a completion`);
  const bodiless = new RecordStore(store.db, { trajectoriesDir: join(mkdtempSync(join(tmpdir(), "commons-cmp-")), "t"), storeBodies: "delta", maskSecrets: true, ownSecrets: [] });
  const nb = record(bodiless);
  await expect(runCompare(deps, { models, source: { requestId: nb } })).rejects.toThrow(`request ${nb} has no stored body (trajectory.store_bodies is not full)`);
  expect(calls).toHaveLength(0);
  expect(compareRows(store).n).toBe(0);
});

test("cost: reported cost marked reported; catalog price computed; uncatalogued passthrough model unknown", async () => {
  const { store, deps } = setup();
  const id = record(store, "chat_completions");
  const r = await runCompare(deps, { models: ["openai/gpt-5-mini", "gpt-5-mini", "some-unlisted-model"], source: { requestId: id } });
  expect(r.lines.map((l) => [l.model, l.cost, l.reported])).toEqual([
    ["openai/gpt-5-mini", 0.00042, true],
    ["gpt-5-mini", (12 * 1 + 3 * 5) / 1e6, false],
    ["some-unlisted-model", null, false],
  ]);
  expect(r.lines[0]).toMatchObject({ servedProvider: "DeepInfra", input: 12, output: 3 });
  expect(r.lines[2]).toMatchObject({ servedProvider: "openai", error: null });
});

test("renderCompareTable: 200-char cut, whitespace collapsed, error lines, - for NULL", () => {
  const r: CompareResult = {
    group: "cmp_0123456789abcdef",
    conversationId: "cv_x",
    lines: [
      { model: "a", servedProvider: "p", ms: 12, input: 3, output: 4, cost: 0.000042, reported: true, answer: `one\n\n  two\tthree ${"x".repeat(300)}`, error: null },
      { model: "bb", servedProvider: null, ms: null, input: null, output: null, cost: null, reported: false, answer: "", error: "upstream.http_500" },
      { model: "c", servedProvider: "q", ms: 5, input: 1, output: 1, cost: 0.5, reported: false, answer: "ok", error: null },
    ],
  };
  const out = renderCompareTable(r).split("\n");
  expect(out[0]).toBe("compare cmp_0123456789abcdef  conversation cv_x");
  expect(out[1]).toMatch(/^model\s+provider\s+ms\s+input\s+output\s+cost\s+answer$/);
  const answer = `one two three ${"x".repeat(300)}`.slice(0, 200);
  expect(out[2]!.endsWith(answer)).toBe(true);
  expect(out[2]).toContain("$0.000042 (reported)");
  expect(out[3]).toMatch(/^bb\s+-\s+-\s+-\s+-\s+unknown\s+error upstream\.http_500$/);
  expect(out[4]).toContain("$0.500000");
  expect(out[4]).not.toContain("(reported)");
});

test("duplicate model names are called once", async () => {
  const { store, deps } = setup();
  const r = await runCompare(deps, { models: ["gpt-5-mini", "claude-haiku-4-5", "gpt-5-mini"], source: { prompt: "hi" } });
  expect(calls).toHaveLength(2);
  expect(r.lines.map((l) => l.model)).toEqual(["gpt-5-mini", "claude-haiku-4-5"]);
  expect(groupRows(store, r.group)).toHaveLength(2);
});
