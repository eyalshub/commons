import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { toOpenAIRequest } from "../src/translate/openai.ts";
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
