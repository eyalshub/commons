import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { toOpenAIRequest } from "../src/translate/openai.ts";
import { anthropicUsage, stopReason, toAnthropicError, toAnthropicMessage } from "../src/translate/anthropic.ts";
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
  expect(["stop", "length", "tool_calls", "function_call", "content_filter", null, "weird"].map(stopReason)).toEqual([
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
