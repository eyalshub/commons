import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { forward } from "../src/forward.ts";
import { sseEvents } from "../src/sse.ts";
import { toOpenAIRequest } from "../src/translate/openai.ts";
import { anthropicUsage, stopReason, toAnthropicError, toAnthropicMessage } from "../src/translate/anthropic.ts";
import { anthropicStream } from "../src/translate/stream.ts";
import { rebuildRequests, type FixtureLine } from "./helpers/replay.ts";

type Obj = Record<string, any>;
const load = (name: string): FixtureLine[] => readFileSync(`fixtures/${name}`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const msgs = (body: Obj): Obj[] => toOpenAIRequest(body).messages as Obj[];

// --- Task 1: Anthropic request → OpenAI Chat request --------------------------

test("system string and system text-block array become one leading system message; cache_control is gone", () => {
  expect(msgs({ model: "m", system: "be brief", messages: [{ role: "user", content: "hi" }] })).toEqual([
    { role: "system", content: "be brief" },
    { role: "user", content: "hi" },
  ]);
  const out = toOpenAIRequest({
    model: "m",
    system: [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }, { type: "text", text: "b" }],
    messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
  });
  expect(out.messages).toEqual([
    { role: "system", content: "a\nb" },
    { role: "user", content: [{ type: "text", text: "hi" }] },
  ]);
  expect(JSON.stringify(out)).not.toContain("cache_control");
  expect(msgs({ model: "m", system: "", messages: [] })).toEqual([]);
  expect(msgs({ model: "m", system: [], messages: [] })).toEqual([]);
});

test("user string and user text/image blocks: base64 image → data URL part, url image → url part", () => {
  expect(msgs({ messages: [{ role: "user", content: "plain" }] })).toEqual([{ role: "user", content: "plain" }]);
  expect(
    msgs({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
            { type: "image", source: { type: "url", url: "https://example.test/a.png" } },
            { type: "document", source: { type: "text", data: "dropped" } },
          ],
        },
      ],
    }),
  ).toEqual([
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        { type: "image_url", image_url: { url: "https://example.test/a.png" } },
      ],
    },
  ]);
});

test("tool_result blocks become role tool messages before the user's text, in order; is_error prefixes Error:", () => {
  expect(
    msgs({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "and then" },
            { type: "tool_result", tool_use_id: "t1", content: "one" },
            { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "two" }, { type: "text", text: "lines" }] },
            { type: "tool_result", tool_use_id: "t3", content: "boom", is_error: true },
          ],
        },
      ],
    }),
  ).toEqual([
    { role: "tool", tool_call_id: "t1", content: "one" },
    { role: "tool", tool_call_id: "t2", content: "two\nlines" },
    { role: "tool", tool_call_id: "t3", content: "Error: boom" },
    { role: "user", content: [{ type: "text", text: "and then" }] },
  ]);
  // only results → no user message
  expect(msgs({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] }] })).toEqual([
    { role: "tool", tool_call_id: "t1", content: "x" },
  ]);
});

test("an image inside a tool_result rides in the following user message after 'Image from tool result <id>:'", () => {
  const img = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BBBB" } };
  expect(
    msgs({
      messages: [
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t9", content: [{ type: "text", text: "screenshot" }, img] },
            { type: "text", text: "what do you see?" },
          ],
        },
      ],
    }),
  ).toEqual([
    { role: "tool", tool_call_id: "t9", content: "screenshot" },
    {
      role: "user",
      content: [
        { type: "text", text: "Image from tool result t9:" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,BBBB" } },
        { type: "text", text: "what do you see?" },
      ],
    },
  ]);
});

test("assistant text + tool_use → content and tool_calls with JSON arguments; tool_use only → content null; thinking dropped", () => {
  expect(
    msgs({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hmm", signature: "sig" },
            { type: "text", text: "I'll " },
            { type: "text", text: "read it." },
            { type: "tool_use", id: "toolu_01", name: "Read", input: { path: "a.sh" } },
          ],
        },
        { role: "assistant", content: [{ type: "redacted_thinking", data: "x" }, { type: "tool_use", id: "toolu_02", name: "Bash", input: {} }] },
        { role: "assistant", content: "just text" },
      ],
    }),
  ).toEqual([
    { role: "assistant", content: "I'll read it.", tool_calls: [{ id: "toolu_01", type: "function", function: { name: "Read", arguments: '{"path":"a.sh"}' } }] },
    { role: "assistant", content: null, tool_calls: [{ id: "toolu_02", type: "function", function: { name: "Bash", arguments: "{}" } }] },
    { role: "assistant", content: "just text" },
  ]);
  expect(msgs({ messages: [{ role: "assistant", content: [{ type: "text", text: "no tools" }] }] })[0]).not.toHaveProperty("tool_calls");
});

test("tools map to functions; a tool without input_schema is dropped; tool_choice auto/any/none/tool and disable_parallel_tool_use map", () => {
  const schema = { type: "object", properties: {} };
  const out = toOpenAIRequest({
    model: "m",
    messages: [],
    tools: [
      { name: "Read", description: "reads", input_schema: schema, cache_control: { type: "ephemeral" } },
      { name: "Bare", input_schema: schema },
      { type: "web_search_20250305", name: "web_search", max_uses: 3 },
    ],
  });
  expect(out.tools).toEqual([
    { type: "function", function: { name: "Read", description: "reads", parameters: schema } },
    { type: "function", function: { name: "Bare", parameters: schema } },
  ]);
  expect(toOpenAIRequest({ messages: [], tools: [{ type: "web_search_20250305", name: "web_search" }] })).not.toHaveProperty("tools");
  const choice = (tool_choice: unknown) => toOpenAIRequest({ messages: [], tool_choice });
  expect(choice({ type: "auto" }).tool_choice).toBe("auto");
  expect(choice({ type: "any" }).tool_choice).toBe("required");
  expect(choice({ type: "none" }).tool_choice).toBe("none");
  expect(choice({ type: "tool", name: "Read" }).tool_choice).toEqual({ type: "function", function: { name: "Read" } });
  expect(choice({ type: "auto", disable_parallel_tool_use: true })).toMatchObject({ tool_choice: "auto", parallel_tool_calls: false });
  expect(choice({ type: "auto" })).not.toHaveProperty("parallel_tool_calls");
});

test("max_tokens, temperature, top_p, stream copied; stop_sequences → stop; metadata, thinking, top_k not copied; input unmodified", () => {
  const body = {
    stream: true,
    top_k: 5,
    metadata: { user_id: "u" },
    thinking: { type: "enabled", budget_tokens: 1000 },
    service_tier: "auto",
    stop_sequences: ["END"],
    top_p: 0.9,
    temperature: 0.2,
    max_tokens: 8192,
    tool_choice: { type: "any", disable_parallel_tool_use: true },
    tools: [{ name: "Read", input_schema: { type: "object" } }],
    messages: [{ role: "user", content: "hi" }],
    system: "s",
    model: "claude-x",
  };
  const before = structuredClone(body);
  const out = toOpenAIRequest(body);
  expect(Object.keys(out)).toEqual(["model", "messages", "tools", "tool_choice", "parallel_tool_calls", "max_tokens", "temperature", "top_p", "stop", "stream"]);
  expect(out).toMatchObject({ model: "claude-x", max_tokens: 8192, temperature: 0.2, top_p: 0.9, stop: ["END"], stream: true });
  expect(body).toEqual(before);
  expect(Object.keys(toOpenAIRequest({ model: "m", messages: [] }))).toEqual(["model", "messages"]);
});

test("determinism: a body and the same body with one more message translate to byte-identical leading messages (Review Focus 1)", () => {
  const fixture = load("claude-code-loop.jsonl");
  const bodies = rebuildRequests(fixture).filter((b) => (b.messages as unknown[]).length > 1);
  expect(bodies.length).toBeGreaterThan(1);
  for (const body of bodies) {
    const messages = body.messages as Obj[];
    const shorter = msgs({ ...body, messages: messages.slice(0, -1) });
    const full = msgs(body);
    expect(JSON.stringify(full.slice(0, shorter.length))).toBe(JSON.stringify(shorter));
    expect(JSON.stringify(toOpenAIRequest(body))).toBe(JSON.stringify(toOpenAIRequest(structuredClone(body))));
  }
  // consecutive fixture requests of the main conversation: each translation starts with the previous one, byte for byte
  const main = rebuildRequests(fixture).filter((_, i) => fixture[i]!.request.new.kind !== "side_call");
  for (let i = 1; i < main.length; i++) {
    const prev = JSON.stringify(msgs(main[i - 1]!)).slice(0, -1);
    expect(JSON.stringify(msgs(main[i]!)).startsWith(prev)).toBe(true);
  }
});

test("the claude-code fixture's rebuilt requests all translate, and every tool_result id matches a tool_calls id earlier in the output", () => {
  const bodies = rebuildRequests(load("claude-code-loop.jsonl"));
  let results = 0;
  for (const body of bodies) {
    const seen = new Set<string>();
    for (const m of msgs(body)) {
      for (const t of m.tool_calls ?? []) seen.add(t.id);
      if (m.role === "tool") {
        results++;
        expect(seen.has(m.tool_call_id)).toBe(true);
      }
    }
  }
  expect(results).toBeGreaterThan(0);
});

// --- Task 2: OpenAI Chat answer and error → Anthropic ---------------------------

const answer = (message: Obj, finish_reason = "stop", usage?: Obj): Obj => ({ id: "chatcmpl_1", object: "chat.completion", choices: [{ index: 0, message, finish_reason }], ...(usage ? { usage } : {}) });

test("stopReason maps stop, length, tool_calls, function_call, content_filter, null and an unknown value", () => {
  expect(["stop", "length", "tool_calls", "function_call", "content_filter", null, "weird"].map((f) => stopReason(f))).toEqual([
    "end_turn", "max_tokens", "tool_use", "tool_use", "refusal", "end_turn", "end_turn",
  ]);
});

test("toAnthropicMessage: text only; tool calls only (no text block); text + two tool calls in order; ids unchanged", () => {
  const usage = { prompt_tokens: 10, completion_tokens: 3 };
  expect(toAnthropicMessage(answer({ role: "assistant", content: "hello", reasoning: "hidden" }, "stop", usage), "claude-x")).toEqual({
    id: "msg_chatcmpl_1", type: "message", role: "assistant", model: "claude-x",
    content: [{ type: "text", text: "hello" }],
    stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  });
  const call = (id: string, name: string, args: string) => ({ id, type: "function", function: { name, arguments: args } });
  expect(toAnthropicMessage(answer({ role: "assistant", content: null, tool_calls: [call("call_a", "Read", '{"path":"x"}')] }, "tool_calls"), "m")).toMatchObject({
    content: [{ type: "tool_use", id: "call_a", name: "Read", input: { path: "x" } }],
    stop_reason: "tool_use",
  });
  expect(toAnthropicMessage(answer({ role: "assistant", content: "", tool_calls: [call("call_a", "Read", "")] }, "tool_calls"), "m").content).toEqual([
    { type: "tool_use", id: "call_a", name: "Read", input: {} },
  ]);
  expect(toAnthropicMessage(answer({ role: "assistant", content: "two things", tool_calls: [call("c1", "Read", "{}"), call("c2", "Bash", '{"cmd":"ls"}')] }, "tool_calls"), "m").content).toEqual([
    { type: "text", text: "two things" },
    { type: "tool_use", id: "c1", name: "Read", input: {} },
    { type: "tool_use", id: "c2", name: "Bash", input: { cmd: "ls" } },
  ]);
  expect(toAnthropicMessage({ choices: [{ message: { content: "x" } }] }, "m").id).toBe("msg_translated");
});

test("tool arguments that are not JSON become input {}", () => {
  const body = answer({ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "Read", arguments: '{"path": "unterminated' } }] }, "tool_calls");
  expect((toAnthropicMessage(body, "m").content as Obj[])[0]!.input).toEqual({});
});

test("anthropicUsage: input excludes cached tokens; missing usage → zeros", () => {
  expect(anthropicUsage({ prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } })).toEqual({
    input_tokens: 200, output_tokens: 50, cache_read_input_tokens: 800, cache_creation_input_tokens: 0,
  });
  expect(anthropicUsage(undefined)).toEqual({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
});

test("toAnthropicError: OpenAI error JSON → Anthropic envelope with the status-mapped type; a non-JSON body is cut to 500 chars", () => {
  const raw = JSON.stringify({ error: { message: "slow down", type: "rate_limit", code: 429 } });
  expect(JSON.parse(toAnthropicError(429, raw))).toEqual({ type: "error", error: { type: "rate_limit_error", message: "slow down" } });
  const types = [400, 401, 403, 404, 413, 429, 503, 529, 500, 502].map((s) => JSON.parse(toAnthropicError(s, "{}")).error.type);
  expect(types).toEqual([
    "invalid_request_error", "authentication_error", "permission_error", "not_found_error", "request_too_large",
    "rate_limit_error", "overloaded_error", "overloaded_error", "api_error", "api_error",
  ]);
  const long = "<html>" + "x".repeat(1000);
  expect(JSON.parse(toAnthropicError(502, long)).error.message).toBe(long.slice(0, 500));
  expect(JSON.parse(toAnthropicError(400, "{}")).error.message).toBe("{}");
});

// --- Task 3: OpenAI stream → Anthropic SSE frames -------------------------------

const chunk = (delta: Obj, finish_reason: string | null = null, extra: Obj = {}): Obj => ({ id: "chatcmpl_s", object: "chat.completion.chunk", model: "gpt-x", choices: [{ index: 0, delta, finish_reason }], ...extra });
const usageChunk = (usage: Obj): Obj => ({ id: "chatcmpl_s", object: "chat.completion.chunk", model: "gpt-x", choices: [], usage });
const parse = (frame: string): { event: string; data: Obj } => {
  const m = /^event: (\S+)\ndata: (.*)\n\n$/s.exec(frame);
  if (!m) throw new Error(`not an SSE frame: ${frame}`);
  return { event: m[1]!, data: JSON.parse(m[2]!) };
};
const run = (events: (Obj | "[DONE]")[], model = "claude-x"): { frames: string[]; evs: { event: string; data: Obj }[] } => {
  const t = anthropicStream(model);
  const frames = events.flatMap((e) => t.feed(e));
  return { frames, evs: frames.map(parse) };
};
/** Review Focus 3: message_start first; blocks start → deltas → stop with indexes 0, 1, 2… and one open at a time. */
function expectLegal(evs: { event: string; data: Obj }[]) {
  expect(evs[0]!.event).toBe("message_start");
  let open: number | null = null;
  let next = 0;
  for (const { event, data } of evs.slice(1)) {
    expect(data.type).toBe(event);
    if (event === "content_block_start") { expect(open).toBeNull(); expect(data.index).toBe(next++); open = data.index; }
    else if (event === "content_block_delta") expect(data.index).toBe(open);
    else if (event === "content_block_stop") { expect(data.index).toBe(open); open = null; }
    else if (event === "message_delta" || event === "message_stop") expect(open).toBeNull();
  }
}

test("text stream: message_start, one text block start/deltas/stop, message_delta end_turn with usage, message_stop", () => {
  const { evs } = run([
    chunk({ role: "assistant" }),
    chunk({ content: "Hel" }),
    chunk({ content: "lo" }),
    chunk({}, "stop"),
    usageChunk({ prompt_tokens: 12, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } }),
    "[DONE]",
  ]);
  expect(evs).toEqual([
    { event: "message_start", data: { type: "message_start", message: { id: "msg_chatcmpl_s", type: "message", role: "assistant", model: "claude-x", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } } },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { input_tokens: 8, output_tokens: 2, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 } } },
    { event: "message_stop", data: { type: "message_stop" } },
  ]);
  expectLegal(evs);
});

test("text then two tool calls with arguments in pieces: blocks 0,1,2, one open at a time, partial_json concatenates to the arguments", () => {
  const { evs } = run([
    chunk({ role: "assistant", content: "Reading." }),
    chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "Read", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] }),
    chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "Bash", arguments: '{"cmd":' } }] }),
    chunk({ tool_calls: [{ index: 1, function: { arguments: '"ls"}' } }] }),
    chunk({}, "tool_calls"),
    "[DONE]",
  ]);
  expectLegal(evs);
  const starts = evs.filter((e) => e.event === "content_block_start").map((e) => e.data.content_block);
  expect(starts).toEqual([
    { type: "text", text: "" },
    { type: "tool_use", id: "call_a", name: "Read", input: {} },
    { type: "tool_use", id: "call_b", name: "Bash", input: {} },
  ]);
  const json = (i: number) => evs.filter((e) => e.event === "content_block_delta" && e.data.index === i).map((e) => e.data.delta.partial_json).join("");
  expect(JSON.parse(json(1))).toEqual({ path: "a" });
  expect(JSON.parse(json(2))).toEqual({ cmd: "ls" });
  expect(evs.filter((e) => e.event === "content_block_delta" && e.data.delta.type === "input_json_delta" && e.data.delta.partial_json === "")).toEqual([]);
  expect(evs.at(-2)!.data.delta.stop_reason).toBe("tool_use");
});

test("finish_reason tool_calls → stop_reason tool_use; length → max_tokens", () => {
  const stop = (finish: string) => run([chunk({ content: "x" }), chunk({}, finish), "[DONE]"]).evs.find((e) => e.event === "message_delta")!.data.delta.stop_reason;
  expect(stop("tool_calls")).toBe("tool_use");
  expect(stop("length")).toBe("max_tokens");
});

test("no [DONE] → no content_block_stop for the open block and no message_stop (Review Focus 3)", () => {
  const { evs } = run([chunk({ content: "partial" }), chunk({}, "stop"), usageChunk({ prompt_tokens: 1, completion_tokens: 1 })]);
  expect(evs.map((e) => e.event)).toEqual(["message_start", "content_block_start", "content_block_delta"]);
});

test("a mid-stream error event emits event: error and nothing after it", () => {
  const t = anthropicStream("claude-x");
  const frames = [chunk({ content: "so far" }), { id: "chatcmpl_s", error: { code: 502, message: "provider died" }, choices: [{ index: 0, delta: {}, finish_reason: "error" }] }].flatMap((e) => t.feed(e));
  const evs = frames.map(parse);
  expect(evs.at(-1)).toEqual({ event: "error", data: { type: "error", error: { type: "api_error", message: "provider died" } } });
  // M7 §9: the open text block is closed before the error frame, as at [DONE]
  expect(evs.map((e) => e.event)).toEqual(["message_start", "content_block_start", "content_block_delta", "content_block_stop", "error"]);
  expect([t.feed(chunk({ content: "more" })), t.feed("[DONE]")]).toEqual([[], []]);
});

test("a tool call without id gets toolu_<n>_<message id>; reasoning deltas emit nothing", () => {
  const { evs } = run([
    chunk({ role: "assistant", reasoning: "thinking..." }),
    chunk({ reasoning_content: "more thinking" }),
    chunk({ content: "ok" }),
    chunk({ tool_calls: [{ index: 0, function: { name: "Read", arguments: "{}" } }] }),
    chunk({}, "tool_calls"),
    "[DONE]",
  ]);
  expect(evs.map((e) => e.event)).toEqual([
    "message_start", "content_block_start", "content_block_delta", "content_block_stop",
    "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop",
  ]);
  expect(evs[4]!.data.content_block).toEqual({ type: "tool_use", id: "toolu_1_msg_chatcmpl_s", name: "Read", input: {} });
  expect(JSON.stringify(evs)).not.toContain("thinking");
  expect(run(["[DONE]"]).evs.map((e) => e.event)).toEqual(["message_start", "message_delta", "message_stop"]);
});

test("every frame parses as SSE with sseEvents and JSON data; the frames re-assembled by forward's Anthropic assembler equal toAnthropicMessage of the same answer", async () => {
  const message = { role: "assistant", content: "Two calls.", tool_calls: [
    { id: "call_a", type: "function", function: { name: "Read", arguments: '{"path":"a.sh"}' } },
    { id: "call_b", type: "function", function: { name: "Bash", arguments: "" } },
  ] };
  const usage = { prompt_tokens: 40, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 30 } };
  // the mock's own OpenAI stream shape, parsed as forward parses it
  const upstream = [
    chunk({ role: "assistant" }),
    chunk({ content: message.content }),
    ...message.tool_calls.map((t, index) => chunk({ tool_calls: [{ index, ...t }] })),
    chunk({}, "tool_calls"),
    usageChunk(usage),
    "[DONE]" as const,
  ];
  const { frames } = run(upstream);
  const toBytes = (parts: string[]) => new ReadableStream<Uint8Array>({ start(c) { for (const p of parts) c.enqueue(Buffer.from(p)); c.close(); } });
  const parsed: { event?: string; data: string }[] = [];
  for await (const ev of sseEvents(toBytes(frames))) parsed.push(ev);
  expect(parsed.length).toBe(frames.length);
  for (const ev of parsed) expect(JSON.parse(ev.data).type).toBe(ev.event);

  // forward against an anthropic-kind upstream that sends the translated frames: its private assembler builds the message
  const server = createServer((_req, res) => {
    _req.resume();
    _req.on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); for (const f of frames) res.write(f); res.end(); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const sink = { writeHead() {}, write() {}, end() {} };
    const cap = await forward(
      {
        resolved: { requested: "claude-x", model: "claude-x", providerName: "a", provider: { kind: "anthropic", key: "sk-test-provider-key", url }, source: "catalog" },
        format: "anthropic",
        body: { model: "claude-x", stream: true, messages: [{ role: "user", content: "hi" }] },
        headers: { "content-type": "application/json" },
        signal: new AbortController().signal,
      },
      sink,
    );
    expect(cap.error).toBeNull();
    expect(cap.parseFault).toBeNull();
    expect(cap.responseBody).toEqual(toAnthropicMessage({ id: "chatcmpl_s", choices: [{ index: 0, message, finish_reason: "tool_calls" }], usage }, "claude-x"));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// --- review round 1 ----------------------------------------------------------------

test("a tool_use without input sends arguments {}", () => {
  expect(msgs({ messages: [{ role: "assistant", content: [{ type: "tool_use", id: "toolu_x", name: "Ping" }] }] })[0]!.tool_calls).toEqual([
    { id: "toolu_x", type: "function", function: { name: "Ping", arguments: "{}" } },
  ]);
});

test("stream tool_calls without index: a new id opens a new block, an entry without id continues the last call", () => {
  const { evs } = run([
    chunk({ tool_calls: [{ id: "call_a", type: "function", function: { name: "Read", arguments: '{"path":' } }] }),
    chunk({ tool_calls: [{ function: { arguments: '"a"}' } }] }),
    chunk({ tool_calls: [{ id: "call_b", type: "function", function: { name: "Bash", arguments: "{}" } }] }),
    chunk({}, "tool_calls"),
    "[DONE]",
  ]);
  expectLegal(evs);
  // M7 §9: both calls are emitted whole at [DONE], each with one input_json_delta (call_b's "{}" included), in upstream order
  expect(evs.map((e) => e.event)).toEqual([
    "message_start",
    "content_block_start", "content_block_delta", "content_block_stop",
    "content_block_start", "content_block_delta", "content_block_stop",
    "message_delta", "message_stop",
  ]);
  expect(evs.filter((e) => e.event === "content_block_start").map((e) => e.data.content_block.id)).toEqual(["call_a", "call_b"]);
  const json = (i: number) => evs.filter((e) => e.event === "content_block_delta" && e.data.index === i).map((e) => e.data.delta.partial_json).join("");
  expect([JSON.parse(json(0)), JSON.parse(json(1))]).toEqual([{ path: "a" }, {}]);
});

test("an empty upstream id gives the same message id on the stream and the JSON path", () => {
  const streamId = run([{ ...chunk({ content: "x" }), id: "" }]).evs[0]!.data.message.id;
  expect(streamId).toBe(toAnthropicMessage({ id: "", choices: [{ message: { content: "x" } }] }, "m").id);
  expect(run(["[DONE]"]).evs[0]!.data.message.id).toBe("msg_translated");
});

test("toOpenAIRequest dropped names: metadata, thinking, top_k, cache_control, block:thinking, tool:<server tool>; output bytes identical with and without the array", () => {
  const body: Obj = {
    model: "m", max_tokens: 100, metadata: { user_id: "u" }, thinking: { type: "enabled", budget_tokens: 1000 }, top_k: 5, temperature: 0,
    system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "Bash", input_schema: { type: "object" } }, { type: "web_search_20250305", name: "web_search" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "hmm", signature: "s" }, { type: "text", text: "ok" }] },
      { role: "user", content: "go" },
    ],
  };
  const dropped: string[] = [];
  expect(JSON.stringify(toOpenAIRequest(body, dropped))).toBe(JSON.stringify(toOpenAIRequest(body)));
  expect([...dropped].sort()).toEqual(["block:thinking", "cache_control", "metadata", "thinking", "tool:web_search", "top_k"]);
  toOpenAIRequest(body, dropped);
  expect(dropped).toHaveLength(6); // unique names
  const plain: string[] = [];
  toOpenAIRequest({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "x" }] }, plain);
  expect(plain).toEqual([]);
});

test("toAnthropicMessage and anthropicStream push reasoning when reasoning fields are dropped", () => {
  const answer = (message: Obj) => ({ id: "c1", choices: [{ message, finish_reason: "stop" }] });
  const d1: string[] = [];
  expect(toAnthropicMessage(answer({ content: "x", reasoning_content: "r" }), "m", d1)).toEqual(toAnthropicMessage(answer({ content: "x", reasoning_content: "r" }), "m"));
  expect(d1).toEqual(["reasoning"]);
  const d0: string[] = [];
  toAnthropicMessage(answer({ content: "x" }), "m", d0);
  expect(d0).toEqual([]);
  const events: (Obj | "[DONE]")[] = [{ id: "c1", choices: [{ delta: { reasoning: "a" } }] }, { choices: [{ delta: { reasoning_content: "b", content: "x" } }] }, "[DONE]"];
  const d2: string[] = [];
  const counted = anthropicStream("m", d2);
  const plain = anthropicStream("m");
  expect(events.flatMap((e) => counted.feed(e))).toEqual(events.flatMap((e) => plain.feed(e)));
  expect(d2).toEqual(["reasoning"]);
});

// --- M7 Task 2: interleaved parallel tool calls stream whole (spec §9) ---------------

test("interleaved tool calls A,B,A,text,B,A: text streams live; A and B are emitted whole at [DONE] with complete arguments; no tool id twice; no frame for an index after its stop", () => {
  const t = anthropicStream("claude-x");
  const before = [
    chunk({ tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "Read", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 1, id: "b", type: "function", function: { name: "Bash", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] }),
    chunk({ content: "ok" }),
    chunk({ tool_calls: [{ index: 1, function: { arguments: '{"cmd":"ls"}' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }),
    chunk({}, "tool_calls"),
  ].flatMap((e) => t.feed(e)).map(parse);
  // while the stream runs: only the text is on the wire, nothing of any tool call
  expect(before.map((e) => e.event)).toEqual(["message_start", "content_block_start", "content_block_delta"]);
  expect(JSON.stringify(before)).not.toContain("tool_use");
  const evs = [...before, ...t.feed("[DONE]").map(parse)];
  expectLegal(evs);
  expect(evs.map((e) => [e.event, e.data.index ?? null])).toEqual([
    ["message_start", null],
    ["content_block_start", 0], ["content_block_delta", 0], ["content_block_stop", 0],
    ["content_block_start", 1], ["content_block_delta", 1], ["content_block_stop", 1],
    ["content_block_start", 2], ["content_block_delta", 2], ["content_block_stop", 2],
    ["message_delta", null], ["message_stop", null],
  ]);
  expect(evs[1]!.data.content_block).toEqual({ type: "text", text: "" });
  expect(evs[2]!.data.delta).toEqual({ type: "text_delta", text: "ok" });
  expect(evs[4]!.data.content_block).toEqual({ type: "tool_use", id: "a", name: "Read", input: {} });
  expect(evs[5]!.data.delta).toEqual({ type: "input_json_delta", partial_json: '{"path":"x"}' });
  expect(evs[7]!.data.content_block).toEqual({ type: "tool_use", id: "b", name: "Bash", input: {} });
  expect(evs[8]!.data.delta).toEqual({ type: "input_json_delta", partial_json: '{"cmd":"ls"}' });
  for (const e of evs.filter((e) => e.event === "content_block_delta" && e.data.delta.type === "input_json_delta")) expect(() => JSON.parse(e.data.delta.partial_json)).not.toThrow();
  expect(evs.at(-2)!.data.delta.stop_reason).toBe("tool_use");
  // no tool id twice; for every index, no frame after its content_block_stop
  const ids = evs.filter((e) => e.event === "content_block_start" && e.data.content_block.type === "tool_use").map((e) => e.data.content_block.id);
  expect(new Set(ids).size).toBe(ids.length);
  const stopped = new Set<number>();
  for (const e of evs) {
    if (typeof e.data.index === "number") expect(stopped.has(e.data.index)).toBe(false);
    if (e.event === "content_block_stop") stopped.add(e.data.index);
  }
});

test("three parallel calls: emitted whole in upstream order with their own ids", () => {
  const { evs } = run([
    chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "A", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 1, id: "c2", type: "function", function: { name: "B", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 2, id: "c3", type: "function", function: { name: "C", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 2, function: { arguments: '{"c":3}' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] }),
    chunk({ tool_calls: [{ index: 1, function: { arguments: '{"b":2}' } }] }),
    chunk({}, "tool_calls"),
    "[DONE]",
  ]);
  expectLegal(evs);
  expect(evs.map((e) => e.event)).toEqual([
    "message_start",
    "content_block_start", "content_block_delta", "content_block_stop",
    "content_block_start", "content_block_delta", "content_block_stop",
    "content_block_start", "content_block_delta", "content_block_stop",
    "message_delta", "message_stop",
  ]);
  expect(evs.filter((e) => e.event === "content_block_start").map((e) => e.data.content_block)).toEqual([
    { type: "tool_use", id: "c1", name: "A", input: {} },
    { type: "tool_use", id: "c2", name: "B", input: {} },
    { type: "tool_use", id: "c3", name: "C", input: {} },
  ]);
  expect(evs.filter((e) => e.event === "content_block_delta").map((e) => JSON.parse(e.data.delta.partial_json))).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
});

test("a single tool call with its arguments in three pieces: one block, one input_json_delta holding the three joined", () => {
  const { evs } = run([
    chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "Read", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] }),
    chunk({}, "tool_calls"),
    "[DONE]",
  ]);
  expectLegal(evs);
  expect(evs.map((e) => e.event)).toEqual(["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  expect(evs[1]!.data.content_block).toEqual({ type: "tool_use", id: "call_a", name: "Read", input: {} });
  expect(evs[2]!.data.delta).toEqual({ type: "input_json_delta", partial_json: '{"path":"a"}' });
});

test("tool calls beside finish_reason stop or none → stop_reason tool_use, in both paths", () => {
  const call = { index: 0, id: "c1", type: "function", function: { name: "Bash", arguments: '{"cmd":"ls"}' } };
  for (const finish of ["stop", null, "length"]) {
    const want = finish === "length" ? "max_tokens" : "tool_use";
    const msg = toAnthropicMessage({ id: "x", choices: [{ message: { content: null, tool_calls: [call] }, finish_reason: finish }] }, "m");
    expect(msg.stop_reason).toBe(want);
    const evs = run([chunk({ tool_calls: [call] }, finish), "[DONE]"]).evs;
    expect(evs.find((e) => e.event === "message_delta")!.data.delta.stop_reason).toBe(want);
  }
  expect(run([chunk({ content: "x" }, "stop"), "[DONE]"]).evs.find((e) => e.event === "message_delta")!.data.delta.stop_reason).toBe("end_turn"); // no calls: unchanged
});
