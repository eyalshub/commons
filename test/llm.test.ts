import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { Catalog } from "../src/catalog.ts";
import type { Config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { COMMONS_CONVERSATION, complete, embed, type OwnCallDeps } from "../src/llm.ts";
import { RecordStore, type TypedError } from "../src/record.ts";

type Obj = Record<string, any>;
type Call = { url: string; headers: Obj; body: Obj; aborted: boolean };
const KEYS = { anthropic: "sk-ant-own-call-key-1", openai: "sk-oa-own-call-key-2" };
const JSON_HDR = { "content-type": "application/json" };

let server: Server;
let url = "";
let mode: "ok" | "hang" | "429" | "sse" | "empty" = "ok";
const calls: Call[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body: Obj = JSON.parse(raw);
      const call: Call = { url: req.url!, headers: req.headers, body, aborted: false };
      calls.push(call);
      res.on("close", () => {
        if (!res.writableFinished) call.aborted = true;
      });
      if (mode === "hang") return; // never answers; the client times out
      if (mode === "429") {
        res.writeHead(429, JSON_HDR);
        return res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }));
      }
      if (mode === "sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        return res.end('event: message_start\ndata: {"type":"message_start"}\n\n');
      }
      res.writeHead(200, JSON_HDR);
      if (mode === "empty") return res.end(JSON.stringify({ object: "list", data: [], usage: { prompt_tokens: 4 } })); // 2xx, nothing usable in it
      if (call.url.endsWith("/embeddings"))
        return res.end(JSON.stringify({ object: "list", data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }], model: body.model, usage: { prompt_tokens: 4, total_tokens: 4 } }));
      if (call.url.endsWith("/chat/completions"))
        return res.end(
          JSON.stringify({ id: "chatcmpl_1", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "same" }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3 } }),
        );
      res.end(
        JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "conflict" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }),
      );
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
  mode = "ok";
  calls.length = 0;
});

function config(): Config {
  return {
    port: 0,
    data_dir: ".",
    providers: {
      anthropic: { kind: "anthropic", key: KEYS.anthropic, url },
      openai: { kind: "openai", key: KEYS.openai, url: `${url}/v1` },
      down: { kind: "openai", url: "http://127.0.0.1:1/v1" },
    },
    models: [
      { name: "claude-haiku-4-5", provider: "anthropic", tier: "fast", price: { in: 1, out: 5 } },
      { name: "gpt-5-mini", provider: "openai", tier: "fast" },
    ],
    aliases: {},
    defaults: { anthropic: "anthropic", openai: "openai" },
    memory: { enabled: true, quiet_minutes: 15, judge_model: "claude-haiku-4-5", reflection_model: "claude-haiku-4-5", embedding: { provider: "openai", model: "text-embedding-3-small" }, max_memories_per_pass: 5, inject_limit: 5 },
    trajectory: { store_bodies: "full", mask_secrets: true },
  };
}

function setup(conversationId = COMMONS_CONVERSATION, maskSecrets = true) {
  const db = openDb(":memory:");
  const dir = join(mkdtempSync(join(tmpdir(), "commons-llm-")), "trajectories");
  const store = new RecordStore(db, { trajectoriesDir: dir, storeBodies: "full", maskSecrets, ownSecrets: Object.values(KEYS) });
  const logs: TypedError[] = [];
  const deps: OwnCallDeps = { catalog: new Catalog(config()), store, conversationId, log: (e) => logs.push(e) };
  return { deps, store, db, dir, logs };
}

const judge = { system: "You compare memories.", user: "<data>a</data>", maxTokens: 64, purpose: "judge" as const, timeoutMs: 2000 };

test("complete on an anthropic model: non-stream body {model,max_tokens,system,messages:[user]}; text and usage captured; one request row origin commons purpose judge, conversation cv_commons, turn_id null", async () => {
  const { deps, store } = setup();
  const out = await complete(deps, { model: "claude-haiku-4-5", ...judge });
  expect(out).toEqual({ text: "conflict", usage: { input: 10, output: 2, cache_read: 0, cache_write: 0 }, model: "claude-haiku-4-5", ms: expect.any(Number) });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("/v1/messages");
  expect(calls[0]!.body).toEqual({ model: "claude-haiku-4-5", max_tokens: 64, system: judge.system, messages: [{ role: "user", content: judge.user }] });
  expect(calls[0]!.headers["anthropic-version"]).toBeDefined();
  const rows = store.requests(COMMONS_CONVERSATION);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    origin: "commons", purpose: "judge", endpoint: "messages", stream: 0, turn_id: null, requested_model: "claude-haiku-4-5", served_model: "claude-haiku-4-5",
    served_provider: "anthropic", usage_input: 10, usage_output: 2, cache_read: 0, cache_write: 0, stop_reason: "end_turn", error_json: null,
  });
  expect(JSON.parse(rows[0]!.delta_json!)).toEqual({ kind: "side_call" });
  expect(JSON.parse(rows[0]!.response_json!).content[0].text).toBe("conflict");
  expect(store.conversation(COMMONS_CONVERSATION)).toMatchObject({ client: "commons", request_count: 1, turn_count: 0 });
});

test("complete on an openai model: messages [system, user]; usage.prompt_tokens → usage_input", async () => {
  const { deps, store } = setup();
  const out = await complete(deps, { model: "gpt-5-mini", ...judge });
  expect(out).toMatchObject({ text: "same", usage: { input: 12, output: 3, cache_read: null, cache_write: null }, model: "gpt-5-mini" });
  expect(calls[0]!.url).toBe("/v1/chat/completions");
  expect(calls[0]!.body).toEqual({ model: "gpt-5-mini", max_tokens: 64, messages: [{ role: "system", content: judge.system }, { role: "user", content: judge.user }] });
  expect(store.requests(COMMONS_CONVERSATION)[0]).toMatchObject({ endpoint: "chat_completions", served_provider: "openai", usage_input: 12, usage_output: 3, cache_read: null, stop_reason: "stop" });
});

test("complete with a bound conversationId records the row on that conversation", async () => {
  const { deps, store } = setup("cv_bound0000000000000000");
  await complete(deps, { model: "claude-haiku-4-5", ...judge });
  expect(store.requests("cv_bound0000000000000000")).toHaveLength(1);
  expect(store.requests(COMMONS_CONVERSATION)).toHaveLength(0);
  expect(store.conversation(COMMONS_CONVERSATION)).toBeUndefined();
});

test("timeout: the fetch is aborted, the row has error upstream.timeout owner provider retry backoff and NULL usage, and complete throws with code upstream.timeout", async () => {
  mode = "hang";
  const { deps, store, db } = setup();
  await expect(complete(deps, { model: "claude-haiku-4-5", ...judge, timeoutMs: 50 })).rejects.toMatchObject({ code: "upstream.timeout", owner: "provider", retry: "backoff" });
  for (let i = 0; i < 50 && !calls[0]?.aborted; i++) await new Promise((r) => setTimeout(r, 10));
  expect(calls[0]!.aborted).toBe(true);
  const [row] = store.requests(COMMONS_CONVERSATION);
  expect(JSON.parse(row!.error_json!)).toEqual({ code: "upstream.timeout", owner: "provider", retry: "backoff" });
  const nulls = db.prepare("select usage_input is null as i, usage_output is null as o, cache_read is null as r from requests").get() as Obj;
  expect(nulls).toEqual({ i: 1, o: 1, r: 1 });
  expect(row!.stop_reason).toBeNull();
  // a caller's own signal, already aborted, is a commons-side abort and still writes a row
  const ac = new AbortController();
  ac.abort();
  await expect(complete(deps, { model: "claude-haiku-4-5", ...judge, signal: ac.signal })).rejects.toMatchObject({ code: "commons.aborted", owner: "commons", retry: "never" });
  expect(store.requests(COMMONS_CONVERSATION)).toHaveLength(2);
});

test("upstream 429: row has upstream.http_429, throws", async () => {
  mode = "429";
  const { deps, store } = setup();
  await expect(complete(deps, { model: "claude-haiku-4-5", ...judge })).rejects.toMatchObject({ code: "upstream.http_429", owner: "provider", retry: "backoff", status: 429 });
  const [row] = store.requests(COMMONS_CONVERSATION);
  expect(JSON.parse(row!.error_json!)).toMatchObject({ code: "upstream.http_429", status: 429 });
  expect(row!.usage_input).toBeNull();
  expect(JSON.parse(row!.response_json!).error.type).toBe("rate_limit_error"); // the provider's answer is kept for the record
});

test("a provider that streams anyway is upstream.bad_response: throws, row keeps the raw text", async () => {
  mode = "sse";
  const { deps, store } = setup();
  await expect(complete(deps, { model: "claude-haiku-4-5", ...judge })).rejects.toMatchObject({ code: "upstream.bad_response", owner: "provider" });
  expect(store.requests(COMMONS_CONVERSATION)[0]!.response_json).toContain("message_start");
});

test("embed: POST <provider url>/embeddings {model,input}; Float32Array of the returned length; row purpose embedding", async () => {
  const { deps, store, logs } = setup();
  const v = await embed(deps, { provider: "openai", model: "text-embedding-3-small", text: "deploy window", timeoutMs: 2000 });
  expect(v).toBeInstanceOf(Float32Array);
  expect(Array.from(v!).map((x) => Math.round(x * 1000) / 1000)).toEqual([0.1, 0.2, 0.3]);
  expect(calls[0]!.url).toBe("/v1/embeddings");
  expect(calls[0]!.body).toEqual({ model: "text-embedding-3-small", input: "deploy window" });
  expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEYS.openai}`);
  expect(store.requests(COMMONS_CONVERSATION)[0]).toMatchObject({ origin: "commons", purpose: "embedding", endpoint: "embeddings", served_provider: "openai", served_model: "text-embedding-3-small", usage_input: 4, usage_output: null, stop_reason: null, error_json: null });
  expect(logs).toEqual([]);
});

test("embed: provider down → null, log commons.embed_failed, row with error", async () => {
  const { deps, store, logs } = setup();
  expect(await embed(deps, { provider: "down", model: "e", text: "x", timeoutMs: 2000 })).toBeNull();
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatchObject({ code: "commons.embed_failed", owner: "commons" });
  expect(JSON.parse(store.requests(COMMONS_CONVERSATION)[0]!.error_json!)).toMatchObject({ code: "upstream.unreachable", owner: "provider", retry: "backoff" });
  // a provider name the config does not have: null, logged, no call and no row
  expect(await embed(deps, { provider: "ghost", model: "e", text: "x", timeoutMs: 2000 })).toBeNull();
  expect(logs).toHaveLength(2);
  expect(calls).toHaveLength(0);
  expect(store.requests(COMMONS_CONVERSATION)).toHaveLength(1);
});

test("the provider key is sent and never appears in request_json or the JSONL", async () => {
  const { deps, store, dir } = setup(COMMONS_CONVERSATION, false); // masking off: the key must be absent from the bodies themselves
  await complete(deps, { model: "claude-haiku-4-5", ...judge });
  await embed(deps, { provider: "openai", model: "e", text: "x", timeoutMs: 2000 });
  expect(calls[0]!.headers["x-api-key"]).toBe(KEYS.anthropic);
  expect(calls[1]!.headers.authorization).toBe(`Bearer ${KEYS.openai}`);
  const rows = store.requests(COMMONS_CONVERSATION);
  const jsonl = readFileSync(join(dir, `${COMMONS_CONVERSATION}.jsonl`), "utf8");
  for (const key of Object.values(KEYS)) {
    for (const r of rows) expect(`${r.request_json}${r.response_json}${r.delta_json}`).not.toContain(key);
    expect(jsonl).not.toContain(key);
  }
});

test("embed: a 2xx with no embedding (data: []) → null, and the row says so: error upstream.bad_response, NULL usage", async () => {
  mode = "empty";
  const { deps, store, db, logs } = setup();
  expect(await embed(deps, { provider: "openai", model: "e", text: "x", timeoutMs: 2000 })).toBeNull();
  expect(logs[0]).toMatchObject({ code: "commons.embed_failed" });
  const [row] = store.requests(COMMONS_CONVERSATION);
  expect(JSON.parse(row!.error_json!)).toMatchObject({ code: "upstream.bad_response", owner: "provider", retry: "never" });
  expect((db.prepare("select usage_input is null as i from requests").get() as Obj).i).toBe(1);
  // complete on a body of the wrong shape (no content array) records the same error and throws
  await expect(complete(deps, { model: "claude-haiku-4-5", ...judge })).rejects.toMatchObject({ code: "upstream.bad_response", owner: "provider", retry: "never" });
  expect(JSON.parse(store.requests(COMMONS_CONVERSATION)[1]!.error_json!)).toMatchObject({ code: "upstream.bad_response" });
});
