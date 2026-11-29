import { describe, test, expect } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { RecordStore, type RequestRecord } from "../src/record.ts";
import { deltaOf, latestUserMessage, personText, textError, turnKey, TurnTracker, type Delta, type ResponseSummary } from "../src/turns.ts";
import type { Identity } from "../src/identity.ts";

const tool = { name: "read", input_schema: { type: "object" } };
const reminder = "<system-reminder>\nenv stuff\n</system-reminder>";
/** The `user` pair deltaOf attaches (memory Stage 1). */
const u = (index: number, text: string) => ({ index, text, key: turnKey(text) });

test("personText strips system-reminder blocks from strings and text blocks", () => {
  expect(personText("fix the bug")).toBe("fix the bug");
  expect(personText(`${reminder}fix the bug`)).toBe("fix the bug");
  expect(personText([{ type: "text", text: reminder }, { type: "text", text: "fix the bug" }])).toBe("fix the bug");
  expect(personText([{ type: "text", text: "a" }, { type: "image", source: {} }, { type: "text", text: "b" }])).toBe("a\nb");
  expect(personText([{ type: "tool_result", tool_use_id: "t1", content: "x" }])).toBe("");
  expect(personText(undefined)).toBe("");
  expect(personText(`<SYSTEM-REMINDER kind="env">
x
</System-Reminder>fix`)).toBe("fix"); // attributes and case variants
});

test("deltaOf: newest user message with text → user_text, scaffolding stripped", () => {
  const body = {
    messages: [{ role: "user", content: [{ type: "text", text: reminder }, { type: "text", text: "fix the bug" }] }],
    tools: [tool],
  };
  expect(deltaOf(body, "anthropic")).toEqual({ kind: "user_text", text: "fix the bug", user: u(0, "fix the bug") });
  expect(deltaOf({ messages: [{ role: "user", content: "plain" }], tools: [tool] }, "anthropic")).toEqual({ kind: "user_text", text: "plain", user: u(0, "plain") });
});

test("deltaOf: tool_result blocks → tool_results with ids and approxTokens = ceil(chars/4)", () => {
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "read", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "abcdefghi" },
          { type: "tool_result", tool_use_id: "toolu_2", content: [{ type: "text", text: "12345" }, { type: "text", text: "678" }] },
          { type: "text", text: reminder },
        ],
      },
    ],
    tools: [tool],
  };
  expect(deltaOf(body, "anthropic")).toEqual({
    kind: "tool_results",
    results: [
      { id: "toolu_1", content: "abcdefghi", approxTokens: 3, chars: 9, error: 0 },
      { id: "toolu_2", content: "12345\n678", approxTokens: 3, chars: 9, error: 0 },
    ],
    user: u(0, "go"),
  });
});

test("deltaOf: trailing role:system messages are skipped when finding the newest message", () => {
  const body = {
    messages: [
      { role: "user", content: "fix it" },
      { role: "system", content: "env block" },
      { role: "system", content: "another" },
    ],
    tools: [tool],
  };
  expect(deltaOf(body, "anthropic")).toEqual({ kind: "user_text", text: "fix it", user: u(0, "fix it") });
  expect(deltaOf({ messages: [{ role: "system", content: "only" }], tools: [tool] }, "anthropic")).toEqual({ kind: "continue", user: null });
});

test("deltaOf: no tools → side_call; last message assistant → continue", () => {
  expect(deltaOf({ messages: [{ role: "user", content: "title this" }] }, "anthropic")).toEqual({ kind: "side_call" });
  expect(deltaOf({ messages: [{ role: "user", content: "title this" }], tools: [] }, "anthropic")).toEqual({ kind: "side_call" });
  expect(
    deltaOf({ messages: [{ role: "user", content: "go" }, { role: "assistant", content: "Sure, I" }], tools: [tool] }, "anthropic"),
  ).toEqual({ kind: "continue", user: u(0, "go") });
  expect(deltaOf({ messages: [], tools: [tool] }, "anthropic")).toEqual({ kind: "continue", user: null });
  // a user message with only scaffolding and no tool results carries nothing new
  expect(deltaOf({ messages: [{ role: "user", content: reminder }], tools: [tool] }, "anthropic")).toEqual({ kind: "continue", user: null });
});

test("deltaOf (openai): last message role user → user_text; role tool → tool_results keyed by tool_call_id", () => {
  const tools = [{ type: "function", function: { name: "read" } }];
  expect(deltaOf({ messages: [{ role: "system", content: "s" }, { role: "user", content: "fix the bug" }], tools }, "openai")).toEqual({
    kind: "user_text",
    text: "fix the bug",
    user: u(1, "fix the bug"),
  });
  expect(deltaOf({ messages: [{ role: "user", content: [{ type: "text", text: `${reminder}fix` }] }], tools }, "openai")).toEqual({
    kind: "user_text",
    text: "fix",
    user: u(0, "fix"),
  });
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "12345678" },
      { role: "tool", tool_call_id: "call_2", content: "abc" },
    ],
    tools,
  };
  expect(deltaOf(body, "openai")).toEqual({
    kind: "tool_results",
    results: [
      { id: "call_1", content: "12345678", approxTokens: 2, chars: 8, error: 0 },
      { id: "call_2", content: "abc", approxTokens: 1, chars: 3, error: 0 },
    ],
    user: u(0, "go"),
  });
  expect(deltaOf({ messages: [{ role: "user", content: "go" }], tools: [] }, "openai")).toEqual({ kind: "side_call" });
});

// --- TurnTracker ---

const identity: Identity = { conversationId: "cv_turns000000000000000000", conversationKey: "k".repeat(64), client: "claude_code" };

function setup(maskSecrets = false) {
  const db = openDb(":memory:");
  const store = new RecordStore(db, {
    trajectoriesDir: join(mkdtempSync(join(tmpdir(), "commons-turns-")), "t"),
    storeBodies: "none",
    maskSecrets,
    ownSecrets: [],
  });
  const tracker = new TurnTracker(store);
  let at = 0;
  /** Writes a request row, then applies the delta and response to the tracker. */
  const step = (delta: Delta, response: ResponseSummary | null, over: Partial<RequestRecord> = {}) => {
    const rec: RequestRecord = {
      identity,
      at: new Date(++at * 1000).toISOString(),
      endpoint: "messages",
      origin: "client",
      requestedModel: "m",
      servedModel: "m",
      servedProvider: "p",
      stream: false,
      requestBody: {},
      responseBody: null,
      delta,
      usage: { input: null, output: null, cache_read: null, cache_write: null },
      costUsd: null,
      firstByteMs: null,
      durationMs: 1,
      stopReason: response?.stopReason ?? null,
      error: null,
      ...over,
    };
    const w = store.write(rec);
    const { turnId } = tracker.apply(w.conversationId, w.requestId, w.seq, delta, response);
    return { ...w, turnId };
  };
  const turns = () => db.prepare("select * from turns where conversation_id = ? order by idx").all(identity.conversationId) as Record<string, unknown>[];
  return { db, store, step, turns };
}

const user = (text: string): Delta => ({ kind: "user_text", text });
const results = (...ids: string[]): Delta => ({ kind: "tool_results", results: ids.map((id) => ({ id, content: `result of ${id}`, approxTokens: 4, chars: 0, error: null })) });
const reply = (stopReason: string | null, ...toolCalls: ResponseSummary["toolCalls"]): ResponseSummary => ({ text: "", toolCalls, stopReason });

test("turns: user_text opens a turn; stop_reason tool_use keeps it open; end_turn closes it", () => {
  const { step, turns, store } = setup();
  const one = step(user("fix the bug"), reply("tool_use", { id: "toolu_1", name: "read", arguments: { path: "a" } }));
  expect(one.turnId).toMatch(/^tn_[0-9a-f]{16}$/);
  expect(turns()).toMatchObject([{ id: one.turnId, idx: 1, started_seq: 1, ended_seq: null, status: "open" }]);
  const two = step(results("toolu_1"), reply("end_turn"));
  expect(two.turnId).toBe(one.turnId);
  expect(turns()).toMatchObject([{ idx: 1, started_seq: 1, ended_seq: 2, status: "completed" }]);
  expect(store.conversation(identity.conversationId)!.turn_count).toBe(1);
  expect(store.requests(identity.conversationId).map((r) => r.turn_id)).toEqual([one.turnId, one.turnId]);
  // OpenAI's name for the same thing keeps the turn open too
  const three = step(user("next"), reply("tool_calls", { id: "call_1", name: "read", arguments: {} }));
  expect(turns()[1]).toMatchObject({ id: three.turnId, idx: 2, status: "open" });
});

test("turns: a second user_text while a turn is open closes the old one as abandoned", () => {
  const { step, turns } = setup();
  const one = step(user("first"), reply("tool_use", { id: "toolu_1", name: "read", arguments: {} }));
  const two = step(user("second"), reply("end_turn"));
  expect(two.turnId).not.toBe(one.turnId);
  expect(turns()).toMatchObject([
    { id: one.turnId, idx: 1, status: "abandoned", ended_seq: null },
    { id: two.turnId, idx: 2, started_seq: 2, ended_seq: 2, status: "completed" },
  ]);
});

test("turns: side_call never opens or closes a turn and gets turn_id null", () => {
  const { step, turns, store } = setup();
  const one = step(user("go"), reply("tool_use", { id: "toolu_1", name: "read", arguments: {} }));
  const side = step({ kind: "side_call" }, reply("end_turn"));
  expect(side.turnId).toBeNull();
  expect(turns()).toMatchObject([{ id: one.turnId, status: "open" }]);
  const alone = setup();
  expect(alone.step({ kind: "side_call" }, reply("end_turn")).turnId).toBeNull();
  expect(alone.turns()).toEqual([]);
  expect(store.requests(identity.conversationId)[1]!.turn_id).toBeNull();
});

test("turns: a null response (upstream error) changes nothing and tags the request with the open turn", () => {
  const { step, turns } = setup();
  const one = step(user("go"), reply("tool_use", { id: "toolu_1", name: "read", arguments: {} }));
  const failed = step(results("toolu_1"), null);
  expect(failed.turnId).toBe(one.turnId);
  expect(turns()).toMatchObject([{ status: "open" }]);
  const fresh = setup();
  expect(fresh.step(user("go"), null).turnId).toBeNull(); // no turn is opened for a failed first request
  expect(fresh.turns()).toEqual([]);
});

test("tool join: tool_use id in response N matches tool_result id in request N+1", () => {
  const { step, db } = setup();
  const one = step(user("go"), reply("tool_use", { id: "toolu_1", name: "read", arguments: { path: "a.ts" } }, { id: "toolu_2", name: "ls", arguments: {} }));
  const rows = () => db.prepare("select * from tool_calls order by tool_use_id").all() as Record<string, unknown>[];
  expect(rows()).toMatchObject([
    { request_id: one.requestId, tool_use_id: "toolu_1", name: "read", arguments_json: '{"path":"a.ts"}', result_request_id: null, result_text: null },
    { request_id: one.requestId, tool_use_id: "toolu_2", name: "ls", result_request_id: null },
  ]);
  const long = "x".repeat(400);
  const two = step(
    { kind: "tool_results", results: [{ id: "toolu_1", content: long, approxTokens: 100, chars: 0, error: null }, { id: "toolu_2", content: "short", approxTokens: 2, chars: 0, error: null }] },
    reply("end_turn"),
  );
  expect(rows()).toMatchObject([
    { tool_use_id: "toolu_1", result_request_id: two.requestId, result_text: "x".repeat(300) },
    { tool_use_id: "toolu_2", result_request_id: two.requestId, result_text: "short" },
  ]);
});

test("turn prompt_text is the opening user_text", () => {
  const { step, turns } = setup();
  step(user("fix the bug in a.ts"), reply("tool_use", { id: "toolu_1", name: "read", arguments: {} }));
  step(results("toolu_1"), reply("end_turn"));
  expect(turns()).toMatchObject([{ prompt_text: "fix the bug in a.ts" }]);
});

test("apply masks prompt_text, tool-call arguments and result_text before storing (mask first, then cut)", () => {
  const { step, db, turns } = setup(true);
  const secret = "API_KEY=abcdefghijklmnopqrstuvwx";
  step(user(`run with ${secret}`), reply("tool_use", { id: "toolu_1", name: "bash", arguments: { command: `export ${secret}` } }));
  step({ kind: "tool_results", results: [{ id: "toolu_1", content: `${secret}
` + "x".repeat(400), approxTokens: 100, chars: 0, error: null }] }, reply("end_turn"));
  const call = db.prepare("select arguments_json, result_text from tool_calls").get() as { arguments_json: string; result_text: string };
  const prompt = turns()[0]!.prompt_text as string;
  for (const col of [prompt, call.arguments_json, call.result_text]) {
    expect(col).not.toContain("abcdefghijklmnopqrstuvwx");
    expect(col).toContain("abcdef…uvwx");
  }
  expect(call.result_text).toHaveLength(300);
});

test("chat deltaOf: no tools, model not a side model → user_text; side model → side_call; tool loops in chat keep tool_results", () => {
  const chat = { model: "mock-chat", sideModels: ["commons-task"] };
  const plain = { model: "mock-chat", messages: [{ role: "user", content: "hy" }, { role: "assistant", content: "hello" }, { role: "user", content: "plan a trip" }] };
  expect(deltaOf(plain, "openai")).toEqual({ kind: "side_call" }); // without chat: unchanged
  expect(deltaOf(plain, "openai", chat)).toEqual({ kind: "user_text", text: "plan a trip", user: u(2, "plan a trip") });
  expect(deltaOf({ ...plain, model: "commons-task" }, "openai", { ...chat, model: "commons-task" })).toEqual({ kind: "side_call" });
  expect(deltaOf({ model: "m", messages: [{ role: "user", content: [{ type: "text", text: "name a cat" }] }] }, "anthropic", chat)).toEqual({ kind: "user_text", text: "name a cat", user: u(0, "name a cat") });
  // an Open WebUI tool loop
  const loop = { model: "mock-chat", tools: [{ type: "function", function: { name: "search_web" } }], messages: [
    { role: "user", content: "news?" }, { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search_web", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "results" },
  ] };
  expect(deltaOf(loop, "openai", chat)).toEqual({ kind: "tool_results", results: [{ id: "c1", content: "results", approxTokens: 2, chars: 7, error: 0 }], user: u(0, "news?") });
  // Open WebUI task prompts (titles, tags, follow-ups, the web-search answer, which carries tools) are side calls on any model
  const task = (text: string, tools?: unknown[]) => ({ model: "mock-chat", ...(tools ? { tools } : {}), messages: [{ role: "user", content: text }] });
  expect(deltaOf(task("### Task:\nGenerate a concise title"), "openai", chat)).toEqual({ kind: "side_call" });
  expect(deltaOf(task("### Task:\nRespond to the user query using the provided context", loop.tools), "openai", chat)).toEqual({ kind: "side_call" });
  expect(deltaOf(task("### Task:\nRespond to the user query", loop.tools), "openai")).toEqual({ kind: "user_text", text: "### Task:\nRespond to the user query", user: u(0, "### Task:\nRespond to the user query") }); // agent: unchanged
  expect(deltaOf(task("a ### Task: in the middle"), "openai", chat)).toEqual({ kind: "user_text", text: "a ### Task: in the middle", user: u(0, "a ### Task: in the middle") });
  // LibreChat's title prompt (UI_TASK_PATTERNS.librechat) on the chat model, OpenAI and Anthropic shape
  const title = "Provide a concise, 5-word-or-less title for the conversation, using title case conventions. Only return the title itself.\n\nConversation:\nUser: hy\nAI: ";
  expect(deltaOf(task(title), "openai", chat)).toEqual({ kind: "side_call" });
  expect(deltaOf({ model: "m", messages: [{ role: "user", content: [{ type: "text", text: title }] }] }, "anthropic", chat)).toEqual({ kind: "side_call" });
  expect(deltaOf(task(title), "openai")).toEqual({ kind: "side_call" }); // agent: no tools, as before
});

const resultRow = (db: ReturnType<typeof openDb>) =>
  db.prepare("select result_text, result_chars, result_error from tool_calls").get() as { result_text: string; result_chars: number; result_error: number | null };
/** One tool call, then the Anthropic or OpenAI body that answers it, through deltaOf. */
function answer(maskSecrets: boolean, body: Record<string, unknown>, format: "anthropic" | "openai") {
  const { step, db } = setup(maskSecrets);
  step(user("go"), reply("tool_use", { id: "toolu_1", name: "read", arguments: {} }));
  step(deltaOf({ ...body, tools: [tool] }, format), reply("end_turn"));
  return resultRow(db);
}
const anthropicResult = (content: string, extra: Record<string, unknown> = {}) => ({
  messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content, ...extra }] }],
});

test("a 50,000-character result stores result_chars 50000 and a 300-character result_text", () => {
  const row = answer(false, anthropicResult("y".repeat(50000)), "anthropic");
  expect(row.result_chars).toBe(50000);
  expect(row.result_text).toHaveLength(300);
});

test("Anthropic is_error true stores 1, false stores 0", () => {
  expect(answer(false, anthropicResult("boom", { is_error: true }), "anthropic").result_error).toBe(1);
  expect(answer(false, anthropicResult("fine", { is_error: false }), "anthropic").result_error).toBe(0);
});

const openaiResult = (content: string) => ({ messages: [{ role: "user", content: "go" }, { role: "tool", tool_call_id: "toolu_1", content }] });

test("an OpenAI tool result starting with Error is flagged 1", () => {
  expect(answer(false, openaiResult("Error: 404 Not Found"), "openai").result_error).toBe(1);
  expect(textError("  error while fetching")).toBe(1);
  expect(textError("ERROR")).toBe(1);
});

test("an OpenAI tool result that is a JSON object with a truthy top-level error is flagged 1", () => {
  expect(answer(false, openaiResult('{"error": "timeout", "url": "x"}'), "openai").result_error).toBe(1);
  expect(textError('{"error": {"code": 500}}')).toBe(1);
  expect(textError('{"error": true}')).toBe(1);
});

test("an ordinary OpenAI tool result is flagged 0", () => {
  expect(answer(false, openaiResult("ok"), "openai")).toMatchObject({ result_chars: 2, result_error: 0 });
  for (const text of ["", "No errors found", '[{"error": "x"}]', '{"data": {"error": "nested"}}', "{not json"]) expect(textError(text), text).toBe(0);
});

test("a JSON result with error: null or false is flagged 0", () => {
  for (const text of ['{"error": null}', '{"error": false}', '{"error": ""}', '{"result": 1}']) expect(textError(text), text).toBe(0);
});

test("Anthropic is_error is unchanged", () => {
  // the text rule is OpenAI's only: an Anthropic result whose text reads like an error keeps its flag
  expect(answer(false, anthropicResult("Error: looks bad", { is_error: false }), "anthropic").result_error).toBe(0);
  expect(answer(false, anthropicResult("fine", { is_error: true }), "anthropic").result_error).toBe(1);
});

test("result_chars is the length of the masked text", () => {
  const secret = "API_KEY=abcdefghijklmnopqrstuvwx";
  const row = answer(true, anthropicResult(`config: ${secret}`), "anthropic");
  expect(row.result_text).not.toContain("abcdefghijklmnopqrstuvwx");
  expect(row.result_chars).toBe(row.result_text.length);
  expect(row.result_chars).not.toBe(`config: ${secret}`.length);
});

describe("latestUserMessage", () => {
  const skills = { role: "assistant", content: null, tool_calls: [{ id: "call_s", type: "function", function: { name: "list_available_skills", arguments: "{}" } }] };
  test("finds the user message before a Skills pair", () => {
    expect(latestUserMessage([{ role: "user", content: "שלום" }, skills, { role: "tool", tool_call_id: "call_s", content: "[]" }], "openai")).toEqual({ index: 0, text: "שלום", key: turnKey("שלום") });
  });
  test("skips trailing system messages", () => {
    expect(latestUserMessage([{ role: "user", content: "a" }, { role: "user", content: "b" }, { role: "system", content: "env" }], "anthropic")).toMatchObject({ index: 1, text: "b" });
  });
  test("skips an assistant prefill", () => {
    expect(latestUserMessage([{ role: "user", content: "a" }, { role: "assistant", content: "{" }], "anthropic")).toMatchObject({ index: 0, text: "a" });
  });
  test("skips a tool_result-only user message", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
    ];
    expect(latestUserMessage(messages, "anthropic")).toEqual({ index: 0, text: "hi", key: turnKey("hi") });
  });
  test("strips system-reminder scaffolding", () => {
    expect(latestUserMessage([{ role: "user", content: [{ type: "text", text: reminder }, { type: "text", text: "fix it" }] }], "anthropic")).toEqual({ index: 0, text: "fix it", key: turnKey("fix it") });
  });
  test("returns null with no person text", () => {
    expect(latestUserMessage([{ role: "user", content: reminder }, { role: "assistant", content: "x" }], "anthropic")).toBeNull();
    expect(latestUserMessage([], "openai")).toBeNull();
  });
});

describe("TurnTracker with the user pair", () => {
  type Fixture = { requests: { body: Record<string, unknown>; response: ResponseSummary }[] };
  const owui = JSON.parse(readFileSync(new URL("./fixtures/owui-skills-turn.json", import.meta.url), "utf8")) as Fixture;
  const send = (s: ReturnType<typeof setup>, i: number) => s.step(deltaOf(owui.requests[i]!.body, "openai"), owui.requests[i]!.response);
  const openaiBody = (...texts: string[]) => ({ tools: [tool], messages: texts.flatMap((t, i) => [{ role: "user", content: t }, ...(i < texts.length - 1 ? [{ role: "assistant", content: "sure" }] : [])]) });

  test("the Skills shape opens a turn", () => {
    const s = setup();
    const one = send(s, 0);
    expect(s.turns()).toMatchObject([{ id: one.turnId, status: "open", turn_key: turnKey("plan a picnic for saturday"), user_index: 1, prompt_text: "plan a picnic for saturday" }]);
  });
  test("a tool-loop step continues the open turn", () => {
    const s = setup();
    const one = send(s, 0);
    expect(send(s, 1).turnId).toBe(one.turnId);
    expect(s.store.conversation(identity.conversationId)!.turn_count).toBe(1);
  });
  test("the final answer closes it", () => {
    const s = setup();
    [0, 1, 2].forEach((i) => send(s, i));
    expect(s.turns()).toMatchObject([{ status: "completed", ended_seq: 3 }]);
  });
  test("the same text at a new position opens a turn", () => {
    const s = setup();
    const one = s.step(deltaOf(openaiBody("ok"), "openai"), reply("stop"));
    const two = s.step(deltaOf(openaiBody("ok", "ok"), "openai"), reply("stop"));
    expect(two.turnId).not.toBe(one.turnId);
    expect(s.turns()).toMatchObject([{ user_index: 0 }, { user_index: 2 }]);
  });
  test("a regenerate joins the closed turn", () => {
    const s = setup();
    const ids = [0, 1, 2].map((i) => send(s, i).turnId);
    expect(send(s, 2).turnId).toBe(ids[0]);
    expect(s.turns()).toMatchObject([{ id: ids[0], status: "completed" }]);
    expect(s.store.conversation(identity.conversationId)!.turn_count).toBe(1);
  });
  test("old rows with null turn_key never match", () => {
    const s = setup();
    const old = s.step(user("plan a picnic for saturday"), reply("tool_calls", { id: "call_x", name: "search_web", arguments: {} })); // a delta without a user pair: a pre-7 row
    expect(s.turns()).toMatchObject([{ id: old.turnId, status: "open", turn_key: null, user_index: null }]);
    const next = send(s, 0);
    expect(next.turnId).not.toBe(old.turnId);
    expect(s.turns()).toMatchObject([{ id: old.turnId, status: "abandoned" }, { id: next.turnId, status: "open" }]);
  });
});
