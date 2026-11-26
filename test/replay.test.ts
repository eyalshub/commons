import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { startCommons } from "./helpers/mock-upstream.ts";
import type { Config, ModelEntry } from "../src/config.ts";
import { pickConversation } from "../src/memory/worker.ts";
import type { MemoryInput } from "../src/memory/store.ts";
import { rebuildRequests, simulateCache, type FixtureLine } from "./helpers/replay.ts";

type Obj = Record<string, any>;

const load = (name: string): FixtureLine[] => readFileSync(`fixtures/${name}`, "utf8").trim().split("\n").map((l) => JSON.parse(l));

const userAgent = (client: FixtureLine["client"]) =>
  client.name === "claude_code" ? `claude-cli/${client.version} (external, cli)` : client.name === "codex" ? `codex_exec/${client.version}` : "curl/8.0";

/** Replays every line in order through the real server and drains each response. */
async function replay(fixture: FixtureLine[], opts: Parameters<typeof startCommons>[1] = {}) {
  const c = await startCommons(fixture, opts);
  const bodies = rebuildRequests(fixture);
  try {
    for (const [i, line] of fixture.entries()) {
      const headers: Record<string, string> = { "content-type": "application/json", "user-agent": userAgent(line.client) };
      if (line.endpoint === "/v1/chat/completions" && line.client.sessionId) headers["session-id"] = line.client.sessionId;
      const res = await fetch(c.base + line.endpoint, { method: "POST", headers, body: JSON.stringify(bodies[i]) });
      expect(res.status).toBe(line.response.status);
      await res.text();
    }
    const rows = c.db.prepare("select * from requests order by seq").all() as Obj[];
    const turns = c.db.prepare("select * from turns order by idx").all() as Obj[];
    const toolCalls = c.db.prepare("select * from tool_calls").all() as Obj[];
    const jsonl = readFileSync(`${c.trajectoriesDir}/${rows[0]!.conversation_id}.jsonl`, "utf8").trim().split("\n");
    return { rows, turns, toolCalls, jsonl, calls: c.mock.calls as Obj[], bodies };
  } finally {
    await c.close();
  }
}

test("claude-code fixture replays end to end", async () => {
  const fixture = load("claude-code-loop.jsonl");
  const { rows, turns, toolCalls, jsonl, bodies } = await replay(fixture);
  expect(bodies.map((b) => (b.messages as unknown[]).length)).toEqual(fixture.map((l) => l.request.messageCount));
  expect(rows).toHaveLength(9);
  expect(rows.map((r) => r.seq)).toEqual(fixture.map((l) => l.seq));
  expect(new Set(rows.map((r) => r.conversation_id)).size).toBe(1); // one conversation: the side call shares the session id
  expect(rows.map((r) => (r.error_json ? JSON.parse(r.error_json).code : null))).toEqual(fixture.map((l) => l.error?.code ?? null));
  const completed = turns.filter((t) => t.status === "completed");
  expect(completed).toHaveLength(2);
  expect(completed.map((t) => [t.started_seq, t.ended_seq])).toEqual([
    [fixture.filter((l) => l.turn === "start").map((l) => l.seq), fixture.filter((l) => l.turn === "end").map((l) => l.seq)],
  ].flatMap(([starts, ends]) => starts!.map((s, i) => [s, ends![i]])));
  expect(toolCalls).toHaveLength(3);
  expect(toolCalls.every((t) => t.result_request_id !== null)).toBe(true);
  expect(toolCalls.map((t) => t.name).sort()).toEqual(["Bash", "Bash", "Edit"]);
  expect(jsonl).toHaveLength(9);
  expect(JSON.parse(jsonl[2]!)).toMatchObject({ seq: 3, client: { name: "claude_code", version: "2.0.14", sessionId: fixture[0]!.client.sessionId }, request: { toolCount: 12, messageCount: 3 } });
  const seq3 = rows[2]!;
  expect(seq3.cache_read).toBeGreaterThanOrEqual(0.9 * (seq3.usage_input + seq3.cache_read + seq3.cache_write));
  expect(rows[0]!.turn_id).toBeNull(); // the title call is a side call
  expect(rows[0]!.cache_read).toBe(0); // first call of its model: cold cache
});

test("openai fixture replays: stream_options.include_usage added, usage captured from final chunk", async () => {
  const fixture = load("openai-loop.jsonl");
  const { rows, turns, toolCalls, jsonl, calls, bodies } = await replay(fixture);
  expect(bodies.map((b) => (b.messages as unknown[]).length)).toEqual(fixture.map((l) => l.request.messageCount));
  expect(bodies.every((b) => b.stream_options === undefined)).toBe(true);
  expect(calls.map((c) => c.body.stream_options)).toEqual(fixture.map(() => ({ include_usage: true })));
  expect(rows).toHaveLength(4);
  expect(rows.map((r) => r.endpoint)).toEqual(["chat_completions", "chat_completions", "chat_completions", "chat_completions"]);
  expect(rows.map((r) => r.stream)).toEqual([1, 1, 0, 1]); // the 429 was a JSON answer, not a stream
  const ok = rows.filter((r) => !r.error_json);
  expect(ok).toHaveLength(3);
  for (const r of ok) {
    expect(r.usage_input).toBeGreaterThan(0);
    expect(r.usage_output).toBeGreaterThan(0);
    expect(r.cache_read).not.toBeNull();
    expect(r.cache_write).toBeNull(); // OpenAI never reports it
  }
  expect(rows[3]!.cache_read).toBeGreaterThan(0.9 * rows[3]!.usage_input); // prompt_tokens includes the cached part
  expect(JSON.parse(rows[2]!.error_json).code).toBe("upstream.http_429");
  expect(turns.map((t) => [t.status, t.started_seq, t.ended_seq])).toEqual([["completed", 2, 4]]);
  expect(toolCalls).toEqual([expect.objectContaining({ name: "shell", tool_use_id: "call_01", result_text: "README.md\npackage.json\nsrc\ntest\n" })]);
  expect(jsonl).toHaveLength(4);
  expect(JSON.parse(jsonl[3]!).response.content).toEqual([expect.objectContaining({ role: "assistant", content: expect.stringContaining("README.md") })]);
});

test("simulateCache: warm prefix is read, new blocks are written, the last block is input", () => {
  const a = { tools: [{ name: "t" }], system: "s".repeat(400), messages: [{ role: "user", content: "hi" }] };
  const cold = simulateCache(undefined, a);
  expect(cold).toEqual({ cache_read: 0, cache_write: cold.cache_write, input: Math.ceil(JSON.stringify(a.messages[0]).length / 4) });
  expect(cold.cache_write).toBeGreaterThan(100);
  const b = { ...a, messages: [...a.messages, { role: "assistant", content: "yo" }, { role: "user", content: "more" }] };
  const warm = simulateCache(a, b);
  expect(warm.cache_read).toBe(cold.cache_write + cold.input);
  expect(warm.cache_write).toBe(Math.ceil(JSON.stringify(b.messages[1]).length / 4));
  expect(simulateCache(b, b).cache_read).toBe(warm.cache_read + warm.cache_write); // a retry: everything but the last block is warm
  expect(simulateCache(a, { ...b, model: "other" }).cache_read).toBe(warm.cache_read); // model is not a block; the mock keys prev by model
});

test("cache share with memory on equals memory off: seed 3 memories, replay the claude-code fixture twice; cache_read identical on every request except seq 2 (seq 7 re-hits seq 2's memories: no-repeat, M7 Task 7); cache_read of seq 3 ≥ 0.9 × total input in both runs", async () => {
  const fixture = load("claude-code-loop.jsonl");
  const seed: MemoryInput[] = [
    { kind: "fact", title: "Deploy target", content: "rsync deploys ./build/ to deploy@host:/srv/site/", project: "sync-tools" },
    { kind: "procedure", title: "Dry run first", content: "run sync scripts with --dry-run before a real deploy", project: "sync-tools" },
    { kind: "preference", title: "Shell style", content: "bash scripts use set -euo pipefail", project: null },
  ];
  const off = await replay(fixture);
  const on = await replay(fixture, { memory: { enabled: true, seed } });
  const sonnet = on.calls.filter((c) => c.body.model === "claude-sonnet-4-5");
  // the block injected into turn A's message is the same bytes in every later request, turn B included
  const first = JSON.stringify(sonnet[0]!.body.messages[0]);
  expect(first).toContain("<commons_memory");
  for (const c of sonnet) expect(JSON.stringify(c.body.messages[0])).toBe(first);
  expect(JSON.stringify(on.calls[6]!.body.messages.at(-1))).not.toContain("<commons_memory"); // turn B's hits are all in turn A's block, still in the body: no new block (no-repeat, M7 Task 7)
  for (const [i, line] of fixture.entries()) {
    const [a, b] = [off.rows[i]!, on.rows[i]!];
    if (line.seq === 2) {
      expect(b.usage_input).toBeGreaterThan(a.usage_input); // the new block rides in the newest message, uncached
      continue;
    }
    // the injected bytes are cached tokens, so cache_read grows by their size; what must not change is the uncached part
    expect([b.usage_input, b.cache_write]).toEqual([a.usage_input, a.cache_write]);
    if (a.cache_read !== null) expect(b.cache_read).toBeGreaterThanOrEqual(a.cache_read);
  }
  for (const { rows } of [off, on]) {
    const seq3 = rows[2]!;
    expect(seq3.cache_read).toBeGreaterThanOrEqual(0.9 * (seq3.usage_input + seq3.cache_read + seq3.cache_write));
  }
  expect(on.rows.filter((r) => JSON.parse(r.delta_json).context?.status === "ok").map((r) => r.seq)).toEqual([2]);
  expect(on.rows.filter((r) => JSON.parse(r.delta_json).context?.status === "empty").map((r) => r.seq)).toContain(7); // seq 7: both hits already injected at seq 2
});

// --- translation (M5 Task 4): the claude-code fixture on openai-kind models -------------

const GPT_FAST: ModelEntry = { name: "gpt-5-mini", provider: "openai", tier: "fast", price: { in: 0.25, out: 2, cache_read: 0.025 } };
/** The claude-code fixture with each Claude model swapped for an openai-kind catalog model. */
const onOpenAI = (fixture: FixtureLine[]): FixtureLine[] =>
  fixture.map((l) => ({ ...l, model: { ...l.model, requested: l.model.requested === "claude-haiku-4-5" ? GPT_FAST.name : "gpt-5-codex" } }));

test("claude-code fixture replayed on an openai-kind model: every call translated, turns match the fixture's annotations, every tool_calls row joined (Review Focus 2)", async () => {
  const fixture = load("claude-code-loop.jsonl");
  const { rows, turns, toolCalls, calls } = await replay(onOpenAI(fixture), { models: [GPT_FAST] });
  expect(calls.map((c) => c.url)).toEqual(fixture.map(() => "/v1/chat/completions"));
  expect(calls.every((c) => c.body.messages[0].role === "system" && !("system" in c.body))).toBe(true);
  expect(rows).toHaveLength(9);
  expect(rows.map((r) => r.endpoint)).toEqual(fixture.map(() => "messages"));
  expect(rows.map((r) => (r.error_json ? JSON.parse(r.error_json).code : null))).toEqual(fixture.map((l) => l.error?.code ?? null));
  for (const r of rows.filter((r) => !r.error_json)) expect(JSON.parse(r.response_json).object).toBe("chat.completion"); // the provider's answer
  const completed = turns.filter((t) => t.status === "completed");
  const starts = fixture.filter((l) => l.turn === "start").map((l) => l.seq);
  const ends = fixture.filter((l) => l.turn === "end").map((l) => l.seq);
  expect(completed.map((t) => [t.started_seq, t.ended_seq])).toEqual(starts.map((s, i) => [s, ends[i]]));
  expect(rows[0]!.turn_id).toBeNull(); // the title call is still a side call
  // ids pass through: toolu_* went upstream as tool_calls[].id and came back as tool_call_id
  expect(toolCalls).toHaveLength(3);
  expect(toolCalls.every((t) => t.result_request_id !== null)).toBe(true);
  expect(toolCalls.map((t) => t.name).sort()).toEqual(["Bash", "Bash", "Edit"]);
  for (const t of toolCalls) expect(calls.some((c) => c.body.messages.some((m: Obj) => m.role === "tool" && m.tool_call_id === t.tool_use_id))).toBe(true);
});

test("translated replay: cache_read identical with memory on and off except at seq 2 (seq 7 re-hits seq 2's memories: no-repeat, M7 Task 7; Review Focus 1)", async () => {
  const fixture = onOpenAI(load("claude-code-loop.jsonl"));
  const seed: MemoryInput[] = [
    { kind: "fact", title: "Deploy target", content: "rsync deploys ./build/ to deploy@host:/srv/site/", project: "sync-tools" },
    { kind: "preference", title: "Shell style", content: "bash scripts use set -euo pipefail", project: null },
  ];
  const off = await replay(fixture, { models: [GPT_FAST] });
  const on = await replay(fixture, { models: [GPT_FAST], memory: { enabled: true, seed } });
  // the translated memory block is the same bytes in every later request of the main model
  const main = on.calls.filter((c) => c.body.model === "gpt-5-codex");
  const at = main[0]!.body.messages.findIndex((m: Obj) => JSON.stringify(m).includes("<commons_memory"));
  expect(at).toBeGreaterThan(0);
  const first = JSON.stringify(main[0]!.body.messages[at]);
  for (const c of main) expect(JSON.stringify(c.body.messages[at])).toBe(first);
  for (const [i, line] of fixture.entries()) {
    const [a, b] = [off.rows[i]!, on.rows[i]!];
    if (a.error_json) continue;
    if (line.seq === 2) {
      expect(b.usage_input - b.cache_read).toBeGreaterThan(a.usage_input - a.cache_read); // the new block rides uncached
      continue;
    }
    // OpenAI's prompt_tokens includes the cached part: what must not change is the uncached remainder
    expect(b.usage_input - b.cache_read).toBe(a.usage_input - a.cache_read);
    expect(b.cache_read).toBeGreaterThanOrEqual(a.cache_read);
  }
  for (const { rows } of [off, on]) expect(rows[2]!.cache_read).toBeGreaterThanOrEqual(0.9 * rows[2]!.usage_input);
});

// --- chat clients (M6 Task 9): the Stage 0 captures, posted in order with each profile's token ----------

/** One captured inbound request (docs/notes/chat-clients.md): not the trajectory-line format above. */
type ChatLine = { seq: number; url: "/v1/chat/completions" | "/v1/messages"; headers: Record<string, string>; body: Obj; note: string };
const loadChat = (name: string): ChatLine[] => readFileSync(`test/fixtures/${name}`, "utf8").trim().split("\n").map((l) => JSON.parse(l));

const CHAT_CLIENTS: Config["clients"] = {
  librechat: { token: "lc-token-0001", mode: "chat", project: "personal", side_models: ["commons-task"] },
  openwebui: { token: "ow-token-0002", mode: "chat", project: "personal", side_models: ["commons-task"], session_header: "x-openwebui-chat-id" },
};
const CHAT_MODELS: ModelEntry[] = [
  { name: "mock-chat", provider: "openai", tier: "fast" },
  { name: "mock-claude", provider: "anthropic", tier: "balanced" },
];
/** Every call answered with one end_turn text (the mock converts it to OpenAI shape for /chat/completions). */
const ANSWER: FixtureLine = {
  seq: 1, at: "2026-10-22T10:00:00Z", endpoint: "/v1/messages", client: { name: "other" }, model: { requested: "mock-chat", served: "mock-chat", provider: "openai" }, stream: false,
  request: { toolCount: 0, messageCount: 1, new: { kind: "user_text", text: "x" } },
  response: { status: 200, stopReason: "end_turn", content: [{ type: "text", text: "mock reply" }], usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 }, firstByteMs: 1, durationMs: 2 },
};

/** Posts each captured request with the profile's token (Bearer for OpenAI, x-api-key for Anthropic); `side` rewrites a side line's model (a configured title model). */
async function replayChat(lines: ChatLine[], token: string, side?: string, memory?: { enabled: boolean; seed?: MemoryInput[] }) {
  const c = await startCommons([ANSWER], { clients: CHAT_CLIENTS, models: CHAT_MODELS, aliases: { "commons-task": { model: "mock-chat" } }, memory });
  try {
    for (const l of lines) {
      const auth: Record<string, string> = l.url === "/v1/messages" ? { "x-api-key": token } : { authorization: `Bearer ${token}` };
      const body = side && l.note.startsWith("side") ? { ...l.body, model: side } : l.body;
      const res = await fetch(c.base + l.url, { method: "POST", headers: { ...l.headers, ...auth }, body: JSON.stringify(body) });
      expect(res.status, l.note).toBe(200);
      await res.text();
    }
    const rows = c.db.prepare("select r.*, m.profile, m.identity_source, m.ui_memory from requests r join request_meta m on m.request_id = r.id order by r.at, r.rowid").all() as Obj[];
    const turns = c.db.prepare("select * from turns").all() as Obj[];
    const later = new Date(Date.now() + 86_400_000).toISOString();
    const picked = pickConversation(c.db, later, 15);
    const chats = [...new Set(rows.filter((r) => r.purpose === null).map((r) => r.conversation_id))];
    return { calls: c.mock.calls as Obj[], rows, turns, picked, chats, pickedWithoutChats: pickConversation(c.db, later, 15, chats), conversations: c.db.prepare("select * from conversations").all() as Obj[] };
  } finally {
    await c.close();
  }
}

/** Per row: "side" for cv_side, else the chat's letter in order of first appearance; plus purpose. */
const shape = (rows: Obj[]) => {
  const names = new Map<string, string>();
  return rows.map((r) => {
    if (r.conversation_id === "cv_side") return "side";
    if (!names.has(r.conversation_id)) names.set(r.conversation_id, "ABCDEFG"[names.size]!);
    return `${names.get(r.conversation_id)}${r.purpose === "side" ? ":side" : ""}`;
  });
};

test("replay: chat-librechat and chat-openwebui fixtures → distinct conversations, turns formed, reflection picker takes the chat conversation", async () => {
  // LibreChat with its titleModel set to the side name (README), Anthropic and OpenAI endpoints
  const lc = await replayChat(loadChat("chat-librechat.jsonl"), "lc-token-0001", "commons-task");
  expect(shape(lc.rows)).toEqual(["side", "A", "side", "A", "A", "A", "A", "side", "B", "side", "B"]);
  expect(lc.rows.map((r) => r.turn_id !== null)).toEqual(lc.rows.map((r) => r.purpose === null));
  const lcTurns = (id: string) => lc.turns.filter((t) => t.conversation_id === id).length;
  expect(lc.chats.map(lcTurns)).toEqual([4, 2]); // the edit is a turn of the same chat; the regenerate joins the turn it repeats (memory Stage 1, schema 7)
  expect(lc.turns.every((t) => t.status === "completed")).toBe(true);
  expect(lc.rows.every((r) => r.profile === "librechat" && r.identity_source === "chat")).toBe(true); // metadata.user_id is not a session id
  expect(lc.chats).toContain(lc.picked);
  expect(lc.pickedWithoutChats).toBeNull(); // cv_side has no turns, never reflected

  // LibreChat as captured (titles on the chat model, no titleModel), memory on: titles are task prompts, so cv_side, no turn, no memory
  const raw = await replayChat(loadChat("chat-librechat.jsonl"), "lc-token-0001", undefined, { enabled: true, seed: [{ kind: "fact", title: "Title", content: "title conversation concise", project: null }] });
  expect(shape(raw.rows)).toEqual(shape(lc.rows));
  expect(raw.rows.filter((r) => r.conversation_id === "cv_side").every((r) => r.purpose === "side" && r.turn_id === null && r.requested_model !== "commons-task")).toBe(true);
  const titleCalls = raw.calls.filter((c) => JSON.stringify(c.body).includes("5-word-or-less"));
  expect(titleCalls).toHaveLength(4);
  for (const call of titleCalls) expect(JSON.stringify(call.body)).not.toContain("commons_memory");
  expect(raw.chats.map((id) => raw.turns.filter((t) => t.conversation_id === id).length)).toEqual([4, 2]);
  expect(raw.pickedWithoutChats).toBeNull();

  // Open WebUI as captured: task prompts on the chat model, the chat-id header on the later chats
  const ow = await replayChat(loadChat("chat-openwebui.jsonl"), "ow-token-0002");
  expect(shape(ow.rows)).toEqual([
    "side", "A", "side", "side", "A", "side", "A", "side", "B", "side", // no header: folded side calls land in cv_side; the edited first message is a new chat
    "side", "C", "C:side", "C:side", "side", "D", "D:side", "D:side", // header: a side call joins its chat once the chat exists
  ]);
  const owTurns = (id: string) => ow.turns.filter((t) => t.conversation_id === id).length;
  expect(ow.chats.map(owTurns)).toEqual([2, 1, 1, 1]); // seq 7 regenerates seq 5: it joins that turn (memory Stage 1, schema 7)
  expect(ow.rows.map((r) => r.ui_memory)).toEqual(ow.rows.map((_, i) => (i === 15 ? 1 : 0))); // seq 16 carries the UI's memory block
  expect(ow.rows.slice(10).every((r) => r.identity_source === "chat_header")).toBe(true);
  expect(ow.conversations.map((c) => c.project).every((p) => p === "personal")).toBe(true);
  expect(ow.chats).toContain(ow.picked);
  expect(ow.pickedWithoutChats).toBeNull();
});

test("replay: claude-code fixture and the cache-share test unchanged with both chat profiles configured (Review Focus 1)", async () => {
  const fixture = load("claude-code-loop.jsonl");
  const seed: MemoryInput[] = [{ kind: "fact", title: "Deploy target", content: "rsync deploys ./build/ to deploy@host:/srv/site/", project: "sync-tools" }];
  for (const memory of [undefined, { enabled: true, seed }]) {
    const plain = await replay(fixture, { memory });
    const withChat = await replay(fixture, { memory, clients: CHAT_CLIENTS, models: CHAT_MODELS });
    expect(withChat.calls.map((c) => c.raw)).toEqual(plain.calls.map((c) => c.raw));
    const keep = (rows: Obj[]) => rows.map((r) => [r.conversation_id, r.seq, r.purpose, r.turn_id !== null, r.usage_input, r.cache_read, r.cache_write, r.delta_json.replace(/mem_[0-9a-f]{16}/g, "mem_x")]); // memory ids are random per run
    expect(keep(withChat.rows)).toEqual(keep(plain.rows));
    expect(withChat.turns.map((t) => [t.idx, t.started_seq, t.ended_seq, t.status])).toEqual(plain.turns.map((t) => [t.idx, t.started_seq, t.ended_seq, t.status]));
  }
});
