import { test, expect, beforeAll, afterAll } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Resolved } from "../src/catalog.ts";
import { forward, prepareBody, type Captured, type UpstreamRequest } from "../src/forward.ts";
import { toAnthropicError, toAnthropicMessage } from "../src/translate/anthropic.ts";
import { toOpenAIRequest } from "../src/translate/openai.ts";

// --- mock upstream: one script at a time, set by each test -----------------

type Script = {
  status?: number;
  contentType?: string;
  headers?: Record<string, string>;
  body?: string; // whole body
  frames?: string[]; // written one by one
  delayMs?: number; // before the headers
  dieAfterFrames?: boolean; // destroy the socket after the frames instead of ending
  hang?: boolean; // never end
};

let server: Server;
let base: string;
let script: Script = {};
let byModel: Record<string, Script> | null = null; // M7 fallback: a script per requested model, over `script`
const models: string[] = []; // the model of every call, in order
let received: { url: string; headers: IncomingMessage["headers"]; body: unknown } | null = null;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      received = { url: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : null };
      const model = (received.body as { model?: string } | null)?.model ?? "";
      models.push(model);
      const s = byModel?.[model] ?? script;
      setTimeout(() => {
        res.writeHead(s.status ?? 200, { "content-type": s.contentType ?? "application/json", ...s.headers });
        if (s.body !== undefined) res.write(s.body);
        for (const f of s.frames ?? []) res.write(f);
        if (s.hang) return;
        if (s.dieAfterFrames) setTimeout(() => res.destroy(), 30); // headers and frames are flushed first
        else res.end();
      }, s.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

// --- helpers ----------------------------------------------------------------

function resolved(kind: "anthropic" | "openai", url = base, providerName: string = kind): Resolved {
  return { requested: "x", model: "served-model", providerName, provider: { kind, key: "sk-test-provider-key", url }, source: "catalog" };
}

function req(over: Partial<UpstreamRequest> & { kind?: "anthropic" | "openai"; url?: string }): UpstreamRequest {
  const kind = over.kind ?? "anthropic";
  return {
    resolved: resolved(kind, over.url ?? base, over.url?.includes("openrouter") ? "openrouter" : kind),
    format: kind,
    body: { model: "x", messages: [{ role: "user", content: "hi" }] },
    headers: { "content-type": "application/json" },
    signal: new AbortController().signal,
    ...over,
  };
}

function sink() {
  const chunks: Uint8Array[] = [];
  const s = {
    status: 0,
    headers: {} as Record<string, string>,
    ended: false,
    writeHead(status: number, headers: Record<string, string>) { s.status = status; s.headers = headers; },
    write(c: Uint8Array) { chunks.push(c); },
    end() { s.ended = true; },
    text: () => Buffer.concat(chunks).toString(),
  };
  return s;
}

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const chunk = (data: unknown) => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

const anthropicScript = [
  sse("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "served-model", content: [], usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 90, output_tokens: 1 } } }),
  sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }),
  sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }),
  sse("content_block_stop", { type: "content_block_stop", index: 0 }),
  sse("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "add", input: {} } }),
  sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"a":' } }),
  sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "1}" } }),
  sse("content_block_stop", { type: "content_block_stop", index: 1 }),
  sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 7 } }),
  sse("message_stop", { type: "message_stop" }),
];

const openaiScript = [
  chunk({ id: "c1", object: "chat.completion.chunk", model: "served-model", choices: [{ index: 0, delta: { role: "assistant", content: "Hi" }, finish_reason: null }] }),
  chunk({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "add", arguments: '{"a"' } }] }, finish_reason: null }] }),
  chunk({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_2", type: "function", function: { name: "sub", arguments: "{}" } }] }, finish_reason: null }] }),
  chunk({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }, finish_reason: null }] }),
  chunk({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
  chunk({ id: "c1", choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 4 } } }),
  chunk("[DONE]"),
];

const nullUsage = { input: null, output: null, cache_read: null, cache_write: null };

// --- prepareBody --------------------------------------------------------------

test("prepareBody: anthropic passthrough changes only the model", () => {
  const body = { model: "sonnet", max_tokens: 5, stream: true, messages: [{ role: "user", content: "hi" }], tools: [{ name: "t" }], metadata: { user_id: "u" } };
  const out = prepareBody(req({ body }));
  expect(out).toEqual({ ...body, model: "served-model" });
  expect(body.model).toBe("sonnet"); // input untouched
});

test("prepareBody: openai stream adds stream_options.include_usage=true; non-stream adds nothing", () => {
  const streamed = prepareBody(req({ kind: "openai", body: { model: "x", stream: true, messages: [] } }));
  expect(streamed).toEqual({ model: "served-model", stream: true, messages: [], stream_options: { include_usage: true } });
  const plain = prepareBody(req({ kind: "openai", body: { model: "x", messages: [] } }));
  expect(plain).toEqual({ model: "served-model", messages: [] });
});

// Stage B: a provider with session_user gets the conversation as the OpenAI `user` (OpenClaw keys its session on it)
const sessionReq = (session: string | undefined, sessionUser: boolean, body: Record<string, unknown>) => {
  const r = req({ kind: "openai", body, session });
  return { ...r, resolved: { ...r.resolved, provider: { ...r.resolved.provider, session_user: sessionUser } } };
};

test("prepareBody: session_user sets user to the conversation key", () => {
  expect(prepareBody(sessionReq("owui:abc", true, { model: "x", messages: [], user: "account-7" })).user).toBe("owui:abc");
});

test("prepareBody: session_user without a session leaves user unset", () => {
  expect("user" in prepareBody(sessionReq(undefined, true, { model: "x", messages: [] }))).toBe(false);
});

test("prepareBody: without session_user the body's user passes through", () => {
  expect(prepareBody(sessionReq("owui:abc", false, { model: "x", messages: [], user: "account-7" })).user).toBe("account-7");
});

// Stage 0b: a provider with strip_tools gets no client tools (Open WebUI's tools would run on the host, outside the sandbox)
const toolBody = () => ({
  model: "x",
  tools: [{ type: "function", function: { name: "search_web" } }],
  tool_choice: "auto",
  parallel_tool_calls: true,
  functions: [{ name: "f" }],
  function_call: "auto",
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search_web", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "result" },
    { role: "function", name: "f", content: "old" },
    { role: "assistant", content: "answer", tool_calls: [{ id: "c2" }], function_call: { name: "f" } },
    { role: "user", content: "next" },
  ],
});
const stripReq = (stripTools: boolean, body: Record<string, unknown>) => {
  const r = req({ kind: "openai", body });
  return { ...r, resolved: { ...r.resolved, provider: { ...r.resolved.provider, strip_tools: stripTools } } };
};

test("prepareBody: strip_tools removes the tool keys and tool/function messages, keeps user and assistant text, leaves the input untouched", () => {
  const body = toolBody();
  const out = prepareBody(stripReq(true, body));
  for (const k of ["tools", "tool_choice", "parallel_tool_calls", "functions", "function_call"]) expect(k in out).toBe(false);
  expect(out.messages).toEqual([
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "answer" },
    { role: "user", content: "next" },
  ]);
  expect(body).toEqual(toolBody()); // input untouched
});

test("prepareBody: without strip_tools the tools pass through", () => {
  const out = prepareBody(stripReq(false, toolBody()));
  expect(out).toEqual({ ...toolBody(), model: "served-model" });
});

test("prepareBody: openrouter adds usage.include=true", () => {
  const out = prepareBody(req({ kind: "openai", url: "https://openrouter.ai/api/v1", body: { model: "x", messages: [] } }));
  expect(out).toEqual({ model: "served-model", messages: [], usage: { include: true } });
});

test("prepareBody: gpt-6 on openai gets max_completion_tokens, and reasoning_effort none with tools", () => {
  const gpt6 = (body: Record<string, unknown>) => prepareBody({ ...req({ kind: "openai", body }), resolved: { ...resolved("openai"), model: "gpt-6-sol" } });
  expect(gpt6({ messages: [], max_tokens: 9, tools: [{ type: "function" }] })).toEqual({ model: "gpt-6-sol", messages: [], max_completion_tokens: 9, tools: [{ type: "function" }], reasoning_effort: "none" });
  expect(gpt6({ messages: [], tools: [{ type: "function" }], reasoning_effort: "low" }).reasoning_effort).toBe("low"); // the client's choice stays
  expect(gpt6({ messages: [] })).toEqual({ model: "gpt-6-sol", messages: [] });
});

test("prepareBody: other openai models keep max_tokens and get no reasoning_effort", () => {
  const out = prepareBody(req({ kind: "openai", body: { model: "x", messages: [], max_tokens: 9, tools: [{ type: "function" }] } }));
  expect(out).toEqual({ model: "served-model", messages: [], max_tokens: 9, tools: [{ type: "function" }] });
});

// --- headers ------------------------------------------------------------------

test("headers: inbound x-api-key and authorization are replaced by the provider key; anthropic-version and anthropic-beta pass through", async () => {
  script = { body: JSON.stringify({ type: "message", content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }) };
  await forward(req({ headers: { "content-type": "application/json", "x-api-key": "client-secret", authorization: "Bearer client-secret", "anthropic-version": "2024-01-01", "anthropic-beta": "tools-2024" } }), sink());
  expect(received?.headers["x-api-key"]).toBe("sk-test-provider-key");
  expect(received?.headers.authorization).toBeUndefined();
  expect(received?.headers["anthropic-version"]).toBe("2024-01-01");
  expect(received?.headers["anthropic-beta"]).toBe("tools-2024");
  expect(received?.url).toBe("/v1/messages");

  await forward(req({ kind: "openai", headers: { "content-type": "application/json", authorization: "Bearer client-secret" } }), sink());
  expect(received?.headers.authorization).toBe("Bearer sk-test-provider-key");
  expect(received?.headers["x-api-key"]).toBeUndefined();
  expect(received?.headers["anthropic-version"]).toBeUndefined();
  expect(received?.url).toBe("/chat/completions");

  await forward(req({ headers: { "content-type": "application/json" } }), sink());
  expect(received?.headers["anthropic-version"]).toBe("2023-06-01");
});

// --- streams ----------------------------------------------------------------

test("anthropic stream: captures text, tool_use input (joined json deltas), stop_reason, usage from message_start + message_delta; bytes reach the sink unchanged", async () => {
  script = { contentType: "text/event-stream", frames: anthropicScript };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.status).toBe(200);
  expect(s.headers["content-type"]).toBe("text/event-stream");
  expect(s.ended).toBe(true);
  expect(s.text()).toBe(anthropicScript.join(""));
  expect(cap.status).toBe(200);
  expect(cap.stream).toBe(true);
  expect(cap.summary).toEqual({ text: "Hello", toolCalls: [{ id: "toolu_1", name: "add", arguments: { a: 1 } }], stopReason: "tool_use" });
  expect(cap.usage).toEqual({ input: 10, output: 7, cache_read: 90, cache_write: 5 });
  expect(cap.error).toBeNull();
  expect(cap.costUsd).toBeNull();
  expect(cap.servedProvider).toBe("anthropic");
  expect(cap.responseBody).toMatchObject({ type: "message", stop_reason: "tool_use", content: [{ type: "text", text: "Hello" }, { type: "tool_use", id: "toolu_1", name: "add", input: { a: 1 } }], usage: { input_tokens: 10, output_tokens: 7 } });
});

test("anthropic stream with CRLF delimiters: same capture, bytes unchanged", async () => {
  const crlf = anthropicScript.map((f) => f.replaceAll("\n", "\r\n"));
  script = { contentType: "text/event-stream", frames: crlf };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.text()).toBe(crlf.join(""));
  expect(cap.error).toBeNull();
  expect(cap.summary).toEqual({ text: "Hello", toolCalls: [{ id: "toolu_1", name: "add", arguments: { a: 1 } }], stopReason: "tool_use" });
  expect(cap.usage).toEqual({ input: 10, output: 7, cache_read: 90, cache_write: 5 });
});

test("openai stream: accumulates tool_calls by index, reads usage from the final chunk, stops at [DONE]", async () => {
  script = { contentType: "text/event-stream", frames: openaiScript };
  const s = sink();
  const cap = await forward(req({ kind: "openai", body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.text()).toBe(openaiScript.join(""));
  expect(cap.summary).toEqual({ text: "Hi", toolCalls: [{ id: "call_1", name: "add", arguments: { a: 1 } }, { id: "call_2", name: "sub", arguments: {} }], stopReason: "tool_calls" });
  expect(cap.usage).toEqual({ input: 12, output: 8, cache_read: 4, cache_write: null });
  expect(cap.error).toBeNull();
  expect(cap.responseBody).toMatchObject({ object: "chat.completion", choices: [{ message: { role: "assistant", content: "Hi", tool_calls: [{ id: "call_1", function: { name: "add", arguments: '{"a":1}' } }, { id: "call_2" }] }, finish_reason: "tool_calls" }] });
});

test("openrouter: servedProvider from the response `provider` field and costUsd from usage.cost", async () => {
  const url = `${base}/openrouter.ai`;
  script = { contentType: "text/event-stream", frames: [
    chunk({ id: "c1", provider: "DeepInfra", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }),
    chunk({ id: "c1", provider: "DeepInfra", choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0.00042 } }),
    chunk("[DONE]"),
  ] };
  const cap = await forward(req({ kind: "openai", url, body: { model: "x", stream: true, messages: [] } }), sink());
  expect(received?.body).toMatchObject({ usage: { include: true }, stream_options: { include_usage: true } });
  expect(cap.servedProvider).toBe("DeepInfra");
  expect(cap.costUsd).toBe(0.00042);
  expect(cap.usage).toEqual({ input: 3, output: 1, cache_read: null, cache_write: null });

  script = { body: JSON.stringify({ id: "c2", provider: "Fireworks", choices: [{ index: 0, message: { role: "assistant", content: "x" }, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1, cost: 0.001 } }) };
  const plain = await forward(req({ kind: "openai", url, body: { model: "x", messages: [] } }), sink());
  expect(plain.servedProvider).toBe("Fireworks");
  expect(plain.costUsd).toBe(0.001);
});

// --- non-stream ---------------------------------------------------------------

test("non-stream json: usage and stop reason from the body; responseBody kept", async () => {
  const body = { id: "msg_2", type: "message", role: "assistant", content: [{ type: "text", text: "Hey" }, { type: "tool_use", id: "toolu_2", name: "add", input: { a: 2 } }], stop_reason: "tool_use", usage: { input_tokens: 4, output_tokens: 3 } };
  script = { body: JSON.stringify(body) };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", messages: [] } }), s);
  expect(s.status).toBe(200);
  expect(s.text()).toBe(JSON.stringify(body));
  expect(cap.stream).toBe(false);
  expect(cap.responseBody).toEqual(body);
  expect(cap.summary).toEqual({ text: "Hey", toolCalls: [{ id: "toolu_2", name: "add", arguments: { a: 2 } }], stopReason: "tool_use" });
  expect(cap.usage).toEqual({ input: 4, output: 3, cache_read: null, cache_write: null });
  expect(cap.servedProvider).toBe("anthropic");

  const oa = { id: "c3", choices: [{ index: 0, message: { role: "assistant", content: "Yo", tool_calls: [{ id: "call_3", type: "function", function: { name: "sub", arguments: '{"b":3}' } }] }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } };
  script = { body: JSON.stringify(oa) };
  const cap2 = await forward(req({ kind: "openai", body: { model: "x", messages: [] } }), sink());
  expect(cap2.summary).toEqual({ text: "Yo", toolCalls: [{ id: "call_3", name: "sub", arguments: { b: 3 } }], stopReason: "stop" });
  expect(cap2.usage).toEqual({ input: 5, output: 2, cache_read: null, cache_write: null });
});

test("count_tokens: upstream path is /v1/messages/count_tokens; usage stays null", async () => {
  script = { body: JSON.stringify({ input_tokens: 42 }) };
  const cap = await forward(req({ endpoint: "count_tokens", body: { model: "x", messages: [] } }), sink());
  expect(received?.url).toBe("/v1/messages/count_tokens");
  expect(cap.usage).toEqual(nullUsage);
  expect(cap.responseBody).toEqual({ input_tokens: 42 });
  expect(cap.error).toBeNull();
});

test("stream request answered with json: stream is false, body kept, no error", async () => {
  const body = { type: "message", content: [{ type: "text", text: "plain" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } };
  script = { body: JSON.stringify(body) };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.text()).toBe(JSON.stringify(body));
  expect(cap.stream).toBe(false);
  expect(cap.error).toBeNull();
  expect(cap.summary.text).toBe("plain");
  expect(cap.usage).toEqual({ input: 2, output: 1, cache_read: null, cache_write: null });
});

// --- failures -----------------------------------------------------------------

test("stream dies mid-way: usage seen so far is kept (message_start's input), stopReason 'aborted', error upstream.stream_closed owner provider retry unknown", async () => {
  script = { contentType: "text/event-stream", frames: anthropicScript.slice(0, 4), dieAfterFrames: true };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.text()).toBe(anthropicScript.slice(0, 4).join(""));
  expect(s.ended).toBe(true);
  expect(cap.usage).toEqual({ input: 10, output: 1, cache_read: 90, cache_write: 5 }); // billed by the provider though the stream was cut
  expect(cap.summary.stopReason).toBe("aborted");
  expect(cap.summary.text).toBe("Hello");
  expect(cap.error).toEqual({ code: "upstream.stream_closed", owner: "provider", retry: "unknown" });

  // an openai stream that ends cleanly but before [DONE] is the same case
  script = { contentType: "text/event-stream", frames: openaiScript.slice(0, 2) };
  const cap2 = await forward(req({ kind: "openai", body: { model: "x", stream: true, messages: [] } }), sink());
  expect(cap2.usage).toEqual(nullUsage);
  expect(cap2.summary.stopReason).toBe("aborted");
  expect(cap2.error?.code).toBe("upstream.stream_closed");
});

test("upstream 429: status and body pass through unchanged; error upstream.http_429 retry backoff; 400 → retry never", async () => {
  const body = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } });
  script = { status: 429, body, headers: { "retry-after": "7" } };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.status).toBe(429);
  expect(s.headers["retry-after"]).toBe("7");
  expect(s.text()).toBe(body);
  expect(s.ended).toBe(true);
  expect(cap.status).toBe(429);
  expect(cap.error).toEqual({ code: "upstream.http_429", owner: "provider", retry: "backoff", status: 429 });
  expect(cap.usage).toEqual(nullUsage);
  expect(cap.summary.stopReason).toBeNull();
  expect(cap.responseBody).toEqual(JSON.parse(body));

  script = { status: 400, body: "nope" };
  const cap2 = await forward(req({}), sink());
  expect(cap2.error).toEqual({ code: "upstream.http_400", owner: "provider", retry: "never", status: 400 });
  expect(cap2.responseBody).toBe("nope");

  script = { status: 503, body: "" };
  const cap3 = await forward(req({}), sink());
  expect(cap3.error?.retry).toBe("backoff");
});

test("firstByteMs measured at the first upstream byte", async () => {
  script = { body: JSON.stringify({ type: "message", content: [], stop_reason: "end_turn", usage: {} }), delayMs: 80 };
  const cap = await forward(req({}), sink());
  expect(cap.firstByteMs).toBeGreaterThanOrEqual(60);
  expect(cap.firstByteMs).toBeLessThan(2000);
  expect(cap.usage).toEqual(nullUsage); // empty usage object fills nothing
});

test("client abort: signal aborts the upstream fetch; error client.aborted; usage seen before the abort is kept", async () => {
  script = { contentType: "text/event-stream", frames: anthropicScript.slice(0, 3), hang: true };
  const ac = new AbortController();
  const s = sink();
  const original = s.write;
  s.write = (c) => { original(c); ac.abort(); }; // abort as soon as the first bytes arrive
  const cap: Captured = await forward(req({ body: { model: "x", stream: true, messages: [] }, signal: ac.signal }), s);
  expect(cap.error).toEqual({ code: "client.aborted", owner: "client", retry: "never" });
  expect(cap.summary.stopReason).toBe("aborted");
  expect(cap.usage).toEqual({ input: 10, output: 1, cache_read: 90, cache_write: 5 }); // message_start arrived before the abort
  expect(s.ended).toBe(true);

  // already aborted before the call: nothing is sent upstream
  received = null;
  const pre = new AbortController();
  pre.abort();
  const cap2 = await forward(req({ signal: pre.signal }), sink());
  expect(cap2.error?.code).toBe("client.aborted");
  expect(received).toBeNull();
});

test("upstream unreachable: 502 to the client, error upstream.unreachable retry backoff", async () => {
  const s = sink();
  const cap = await forward(req({ url: "http://127.0.0.1:1" }), s);
  expect(s.status).toBe(502);
  expect(s.ended).toBe(true);
  expect(cap.status).toBe(502);
  expect(cap.error).toMatchObject({ code: "upstream.unreachable", owner: "provider", retry: "backoff" });
});

test("a frame the assembler cannot parse is logged as commons.parse_failed; the rest of the stream is still drained and assembled", async () => {
  const frames = [...anthropicScript.slice(0, 5), "data: not-json\n\n", ...anthropicScript.slice(5)];
  script = { contentType: "text/event-stream", frames };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.text()).toBe(frames.join(""));
  expect(s.ended).toBe(true);
  expect(cap.error).toBeNull();
  expect(cap.parseFault).toEqual({ code: "commons.parse_failed", owner: "commons", retry: "never" });
  expect(cap.usage).toEqual({ input: 10, output: 7, cache_read: 90, cache_write: 5 });
  expect(cap.summary).toEqual({ text: "Hello", toolCalls: [{ id: "toolu_1", name: "add", arguments: { a: 1 } }], stopReason: "tool_use" });
});

// --- translation (M5 Task 4): anthropic client, openai-kind provider ------------

const claudeBody = { model: "claude-x", system: "Be terse.", max_tokens: 64, messages: [{ role: "user", content: "hi" }] };
const translatedReq = (over: Partial<UpstreamRequest> & { url?: string } = {}) => req({ kind: "openai", format: "anthropic", body: claudeBody, ...over });
const sequentialScript = [
  chunk({ id: "c7", object: "chat.completion.chunk", model: "served-model", choices: [{ index: 0, delta: { role: "assistant", content: "Hi" }, finish_reason: null }] }),
  chunk({ id: "c7", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "add", arguments: '{"a"' } }] }, finish_reason: null }] }),
  chunk({ id: "c7", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }, finish_reason: null }] }),
  chunk({ id: "c7", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_2", type: "function", function: { name: "sub", arguments: "{}" } }] }, finish_reason: null }] }),
  chunk({ id: "c7", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
  chunk({ id: "c7", choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 4 } } }),
  chunk("[DONE]"),
];
const eventTypes = (text: string) => [...text.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);

test("translated non-stream: upstream got an OpenAI body at /chat/completions; client got an Anthropic message; Captured has the provider's usage", async () => {
  const oa = { id: "c9", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Hi", tool_calls: [{ id: "call_9", type: "function", function: { name: "add", arguments: '{"a":1}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 8 } } };
  script = { body: JSON.stringify(oa) };
  const s = sink();
  const cap = await forward(translatedReq(), s);
  expect(received?.url).toBe("/chat/completions");
  expect(received?.body).toEqual({ ...toOpenAIRequest(claudeBody), model: "served-model" });
  expect(s.status).toBe(200);
  expect(s.text()).toBe(JSON.stringify(toAnthropicMessage(oa, "claude-x")));
  expect(cap.responseBody).toEqual(oa); // the record keeps the provider's answer
  expect(cap.usage).toEqual({ input: 20, output: 4, cache_read: 8, cache_write: null });
  expect(cap.summary).toEqual({ text: "Hi", toolCalls: [{ id: "call_9", name: "add", arguments: { a: 1 } }], stopReason: "tool_calls" });
  expect(cap.error).toBeNull();

  script = { body: "not json", contentType: "text/plain" }; // a 2xx that is not JSON passes raw
  const raw = sink();
  await forward(translatedReq(), raw);
  expect(raw.text()).toBe("not json");
});

test("translated stream: upstream got stream_options.include_usage; client got legal Anthropic events ending in message_stop; Captured usage from the usage chunk", async () => {
  script = { contentType: "text/event-stream", frames: sequentialScript };
  const s = sink();
  const cap = await forward(translatedReq({ body: { ...claudeBody, stream: true } }), s);
  expect(received?.body).toMatchObject({ model: "served-model", stream: true, stream_options: { include_usage: true }, messages: [{ role: "system", content: "Be terse." }, { role: "user", content: "hi" }] });
  expect(s.headers["content-type"]).toBe("text/event-stream");
  expect(eventTypes(s.text())).toEqual([ // M7 §9: each tool call is emitted whole at [DONE], its argument pieces joined into one delta
    "message_start",
    "content_block_start", "content_block_delta", "content_block_stop",
    "content_block_start", "content_block_delta", "content_block_stop",
    "content_block_start", "content_block_delta", "content_block_stop",
    "message_delta", "message_stop",
  ]);
  expect(cap.stream).toBe(true);
  expect(cap.usage).toEqual({ input: 12, output: 8, cache_read: 4, cache_write: null });
  expect(cap.summary).toEqual({ text: "Hi", toolCalls: [{ id: "call_1", name: "add", arguments: { a: 1 } }, { id: "call_2", name: "sub", arguments: {} }], stopReason: "tool_calls" });
  expect(cap.responseBody).toMatchObject({ object: "chat.completion", choices: [{ finish_reason: "tool_calls" }] });

  // Task 3's last check: the client's frames, re-assembled by forward's Anthropic assembler, equal toAnthropicMessage of the same answer
  script = { contentType: "text/event-stream", frames: [s.text()] };
  const again = await forward(req({ body: { model: "claude-x", stream: true, messages: [] } }), sink());
  expect(again.error).toBeNull();
  expect(again.parseFault).toBeNull();
  expect(again.responseBody).toEqual(toAnthropicMessage(cap.responseBody as Record<string, unknown>, "claude-x"));
});

test("translated stream that dies before [DONE]: no message_stop to the client; error upstream.stream_closed, stopReason aborted, NULL usage", async () => {
  script = { contentType: "text/event-stream", frames: sequentialScript.slice(0, 3), dieAfterFrames: true };
  const s = sink();
  const cap = await forward(translatedReq({ body: { ...claudeBody, stream: true } }), s);
  // M7 §9: tool calls are collected until [DONE], so a stream that dies before it leaves the text block open and the collected calls unsent
  expect(eventTypes(s.text())).toEqual(["message_start", "content_block_start", "content_block_delta"]);
  expect(s.ended).toBe(true);
  expect(cap.error).toEqual({ code: "upstream.stream_closed", owner: "provider", retry: "unknown" });
  expect(cap.summary.stopReason).toBe("aborted");
  expect(cap.usage).toEqual(nullUsage);
});

test("translated 429: client gets the Anthropic error envelope rate_limit_error with status 429; retry-after passed", async () => {
  const body = JSON.stringify({ error: { message: "slow down", type: "rate_limit_exceeded", code: null } });
  script = { status: 429, body, headers: { "retry-after": "7" } };
  const s = sink();
  const cap = await forward(translatedReq({ body: { ...claudeBody, stream: true } }), s);
  expect(s.status).toBe(429);
  expect(s.headers["retry-after"]).toBe("7");
  expect(s.text()).toBe(toAnthropicError(429, body));
  expect(JSON.parse(s.text())).toMatchObject({ type: "error", error: { type: "rate_limit_error" } });
  expect(cap.error).toEqual({ code: "upstream.http_429", owner: "provider", retry: "backoff", status: 429 });
  expect(cap.responseBody).toEqual(JSON.parse(body));
});

test("translated OpenRouter stream: usage.cost and provider land on Captured", async () => {
  script = { contentType: "text/event-stream", frames: [
    chunk({ id: "c8", provider: "DeepInfra", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }),
    chunk({ id: "c8", provider: "DeepInfra", choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0.00042 } }),
    chunk("[DONE]"),
  ] };
  const s = sink();
  const cap = await forward(translatedReq({ url: `${base}/openrouter.ai`, body: { ...claudeBody, stream: true } }), s);
  expect(received?.body).toMatchObject({ usage: { include: true }, stream_options: { include_usage: true } });
  expect(cap.servedProvider).toBe("DeepInfra");
  expect(cap.costUsd).toBe(0.00042);
  expect(eventTypes(s.text()).at(-1)).toBe("message_stop");
});

test("passthrough unchanged: the M1 prepareBody and byte-identity tests still pass untouched", () => {
  // same-format bodies are never translated: no system message is added, nothing is dropped
  expect(prepareBody(req({ body: claudeBody }))).toEqual({ ...claudeBody, model: "served-model" });
  const oa = { model: "x", messages: [{ role: "user", content: "hi" }], metadata: { keep: true } };
  expect(prepareBody(req({ kind: "openai", body: oa }))).toEqual({ ...oa, model: "served-model" });
});

// --- OpenRouter's Anthropic endpoint (M5 Task 5): frames shaped as the D5 capture shows them ----------

test("Anthropic stream from an openrouter.ai url: cost_usd and served_provider from the frames that carry them", async () => {
  const [start, ...rest] = anthropicScript;
  const message = JSON.parse(start!.split("data: ")[1]!).message;
  script = { contentType: "text/event-stream", frames: [
    sse("message_start", { type: "message_start", message: { ...message, provider: "Claude Platform on AWS" } }),
    ...rest.slice(0, -2),
    sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 7, cost: 0.0000083, cost_details: { upstream_inference_cost: 0.0000083 }, is_byok: false } }),
    rest.at(-1)!,
  ] };
  const cap = await forward(req({ url: `${base}/openrouter.ai`, body: { model: "x", stream: true, messages: [] } }), sink());
  expect(received?.body).toMatchObject({ usage: { include: true } });
  expect(cap.error).toBeNull();
  expect(cap.costUsd).toBe(0.0000083);
  expect(cap.servedProvider).toBe("Claude Platform on AWS");
  expect(cap.usage).toEqual({ input: 10, output: 7, cache_read: 90, cache_write: 5 });
});

test("Anthropic stream without cost fields: costUsd null and servedProvider the configured name, as before", async () => {
  script = { contentType: "text/event-stream", frames: anthropicScript };
  const cap = await forward(req({ url: `${base}/openrouter.ai`, body: { model: "x", stream: true, messages: [] } }), sink());
  expect(cap.error).toBeNull();
  expect(cap.costUsd).toBeNull();
  expect(cap.servedProvider).toBe("openrouter");
});

// --- review round 1 (stage 2) -----------------------------------------------------

test("a translator throw (tool_calls not an array) is a parseFault; the assembler still gets the event and its usage", async () => {
  script = { contentType: "text/event-stream", frames: [
    sequentialScript[0]!,
    chunk({ id: "c7", choices: [{ index: 0, delta: { tool_calls: {} }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } }),
    chunk("[DONE]"),
  ] };
  const cap = await forward(translatedReq({ body: { ...claudeBody, stream: true } }), sink());
  expect(cap.parseFault).toEqual({ code: "commons.parse_failed", owner: "commons", retry: "never" });
  expect(cap.error).toBeNull();
  expect(cap.usage).toEqual({ input: 5, output: 2, cache_read: null, cache_write: null });
});

test("translated 2xx JSON array passes raw under the upstream content-type", async () => {
  script = { contentType: "text/plain", body: "[1,2]" };
  const s = sink();
  await forward(translatedReq(), s);
  expect(s.text()).toBe("[1,2]");
  expect(s.headers["content-type"]).toBe("text/plain");
});

test("translated JSON the translator built is sent as application/json; a raw 2xx keeps the upstream content-type", async () => {
  script = { status: 500, contentType: "text/html", body: "<html>oops</html>", headers: { "retry-after": "3" } };
  const s = sink();
  await forward(translatedReq(), s);
  expect(s.status).toBe(500);
  expect(s.headers).toMatchObject({ "content-type": "application/json", "retry-after": "3" });
  expect(s.text()).toBe(toAnthropicError(500, "<html>oops</html>"));

  script = { contentType: "text/plain", body: JSON.stringify({ id: "c1", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }) };
  const ok = sink();
  await forward(translatedReq(), ok);
  expect(ok.headers["content-type"]).toBe("application/json");
  expect(JSON.parse(ok.text())).toMatchObject({ type: "message", content: [{ type: "text", text: "ok" }] });

  script = { contentType: "text/plain", body: "plain" };
  const raw = sink();
  await forward(translatedReq(), raw);
  expect(raw.headers["content-type"]).toBe("text/plain");
});

test("translated non-stream body cut mid-way: the client still gets one head, a 502 envelope", async () => {
  script = { body: '{"id":"c1","choi', dieAfterFrames: true };
  const s = sink();
  const cap = await forward(translatedReq(), s);
  expect(cap.error).toMatchObject({ code: "upstream.unreachable" });
  expect(s.status).toBe(502);
  expect(s.headers["content-type"]).toBe("application/json");
  expect(JSON.parse(s.text())).toMatchObject({ type: "error", error: { type: "upstream.unreachable" } });
  expect(s.ended).toBe(true);
});

// --- M7 Task 4: one fallback attempt before anything is headed --------------------------------------------------

const ok = (text: string) => ({ status: 200, body: JSON.stringify({ id: "msg_2", type: "message", role: "assistant", model: "fallback-model", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } }) });
const fallbackReq = (over: Partial<UpstreamRequest> & { url?: string } = {}) =>
  req({ fallback: { ...resolved("anthropic"), model: "fallback-model" }, ...over });
const fresh = () => { byModel = null; models.length = 0; script = {}; };

test("429 on the first attempt with fallback set: the client gets the fallback's 200 body, servedModel = fallback, attempts = [{ reason rate_limited, status 429, retryAfter '2' }], the mock saw both models once", async () => {
  fresh();
  byModel = { "served-model": { status: 429, body: '{"type":"error","error":{"type":"rate_limit_error","message":"slow"}}', headers: { "retry-after": "2" } }, "fallback-model": ok("from b") };
  const s = sink();
  const cap = await forward(fallbackReq(), s);
  expect(models).toEqual(["served-model", "fallback-model"]);
  expect(s.status).toBe(200);
  expect(s.headers["retry-after"]).toBeUndefined();
  expect(JSON.parse(s.text())).toMatchObject({ content: [{ type: "text", text: "from b" }] });
  expect(s.ended).toBe(true);
  expect(cap.status).toBe(200);
  expect(cap.error).toBeNull();
  expect(cap.servedModel).toBe("fallback-model");
  expect(cap.summary.text).toBe("from b");
  expect(cap.usage).toMatchObject({ input: 3, output: 2 });
  expect(cap.attempts).toEqual([{ model: "served-model", provider: "anthropic", reason: "rate_limited", status: 429, retryAfter: "2", ms: expect.any(Number) }]);
});

test("refused connection then 200: attempts [{ reason unreachable, status null }]", async () => {
  fresh();
  script = ok("from b");
  const s = sink();
  const cap = await forward(fallbackReq({ url: "http://127.0.0.1:1", fallback: { ...resolved("anthropic", base), model: "fallback-model" } }), s);
  expect(models).toEqual(["fallback-model"]);
  expect(s.status).toBe(200);
  expect(cap.status).toBe(200);
  expect(cap.error).toBeNull();
  expect(cap.servedModel).toBe("fallback-model");
  expect(cap.attempts).toEqual([{ model: "served-model", provider: "anthropic", reason: "unreachable", status: null, retryAfter: null, ms: expect.any(Number) }]);
});

test("stream with no headers within headersTimeoutMs: aborted as upstream.unreachable, 502; with a fallback set, the fallback answers", async () => {
  fresh();
  script = { contentType: "text/event-stream", frames: anthropicScript, delayMs: 400 };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] }, headersTimeoutMs: 50 }), s);
  expect(s.status).toBe(502);
  expect(cap.error).toMatchObject({ code: "upstream.unreachable", owner: "provider", retry: "backoff", message: "no response headers within 0.05 s" });

  fresh();
  byModel = { "served-model": { contentType: "text/event-stream", frames: anthropicScript, delayMs: 400 }, "fallback-model": { contentType: "text/event-stream", frames: anthropicScript } };
  const s2 = sink();
  const cap2 = await forward(fallbackReq({ body: { model: "x", stream: true, messages: [] }, headersTimeoutMs: 50 }), s2);
  expect(cap2.error).toBeNull();
  expect(cap2.servedModel).toBe("fallback-model");
  expect(cap2.attempts).toEqual([{ model: "served-model", provider: "anthropic", reason: "unreachable", status: null, retryAfter: null, ms: expect.any(Number) }]);

  // a non-stream call is never timed out here: its headers wait for the whole answer
  fresh();
  script = { ...ok("slow but fine"), delayMs: 150 };
  const cap3 = await forward(req({ headersTimeoutMs: 50 }), sink());
  expect(cap3.error).toBeNull();
});

test("503 then 503: the client gets the second 503, attempts has one entry, no third call", async () => {
  fresh();
  const err = (text: string) => ({ status: 503, body: JSON.stringify({ type: "error", error: { type: "api_error", message: text } }) });
  byModel = { "served-model": err("first"), "fallback-model": err("second") };
  const s = sink();
  const cap = await forward(fallbackReq(), s);
  expect(models).toEqual(["served-model", "fallback-model"]);
  expect(s.status).toBe(503);
  expect(JSON.parse(s.text()).error.message).toBe("second");
  expect(cap.status).toBe(503);
  expect(cap.error).toMatchObject({ code: "upstream.http_503", retry: "backoff" });
  expect(cap.servedModel).toBe("fallback-model");
  expect(cap.attempts).toHaveLength(1);
  expect(cap.attempts[0]).toMatchObject({ model: "served-model", reason: "unavailable", status: 503, retryAfter: null });
});

test("400 with fallback set: passed through, attempts [], one call", async () => {
  fresh();
  script = { status: 400, body: '{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}' };
  const s = sink();
  const cap = await forward(fallbackReq(), s);
  expect(models).toEqual(["served-model"]);
  expect(s.status).toBe(400);
  expect(JSON.parse(s.text()).error.message).toBe("bad");
  expect(cap.error).toMatchObject({ code: "upstream.http_400", retry: "never" });
  expect(cap.servedModel).toBe("served-model");
  expect(cap.attempts).toEqual([]);
});

test("stream that closes after its first byte: upstream.stream_closed, attempts [], one call", async () => {
  fresh();
  script = { contentType: "text/event-stream", frames: anthropicScript.slice(0, 2), dieAfterFrames: true };
  const s = sink();
  const cap = await forward(fallbackReq({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(models).toEqual(["served-model"]);
  expect(s.status).toBe(200);
  expect(cap.error).toMatchObject({ code: "upstream.stream_closed" });
  expect(cap.servedModel).toBe("served-model");
  expect(cap.attempts).toEqual([]);
});

test("no fallback set: a 429 is passed through exactly as before (existing assertions)", async () => {
  fresh();
  const body = '{"type":"error","error":{"type":"rate_limit_error","message":"slow"}}';
  script = { status: 429, body, headers: { "retry-after": "7" } };
  const s = sink();
  const cap = await forward(req({}), s);
  expect(models).toEqual(["served-model"]);
  expect(s.status).toBe(429);
  expect(s.headers["retry-after"]).toBe("7");
  expect(s.text()).toBe(body);
  expect(cap.error).toEqual({ code: "upstream.http_429", owner: "provider", retry: "backoff", status: 429 });
  expect(cap.servedModel).toBe("served-model");
  expect(cap.attempts).toEqual([]);
  fresh();
});
