import { test, expect } from "vitest";
import { chatKey, conversationKey, identify } from "../src/identity.ts";
import type { Matched } from "../src/profiles.ts";

const UUID = "11111111-2222-3333-4444-555555555555";

test("conversationKey ignores model, messages and cache_control, sorts keys", () => {
  const a = conversationKey(
    [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
    [{ name: "t", input_schema: { b: 1, a: 2, cache_control: { type: "ephemeral" } } }],
  );
  const b = conversationKey("s", [{ input_schema: { a: 2, b: 1 }, name: "t" }]); // string system normalises to one text block
  expect(a).toBe(b);
  expect(a).toMatch(/^[0-9a-f]{64}$/);
  expect(conversationKey("s", [])).not.toBe(b);
  expect(conversationKey("other", [{ name: "t", input_schema: { a: 2, b: 1 } }])).not.toBe(b);
});

test("session id: header wins, then metadata.user_id, then none", () => {
  expect(identify({ "x-claude-code-session-id": "abc" }, {}, "anthropic").sessionId).toBe("abc");
  expect(
    identify({ "x-claude-code-session-id": "abc" }, { metadata: { user_id: `user_x_session_${UUID}` } }, "anthropic").sessionId,
  ).toBe("abc");
  expect(identify({}, { metadata: { user_id: `user_x_account_y_session_${UUID}` } }, "anthropic").sessionId).toBe(UUID);
  expect(identify({ "session-id": "cdx" }, {}, "openai").sessionId).toBe("cdx");
  expect(identify({}, { metadata: { user_id: `user_x_session_${UUID}` } }, "openai").sessionId).toBeUndefined();
  expect(identify({}, { metadata: { user_id: "user_x" } }, "anthropic").sessionId).toBeUndefined();
  expect(identify({}, {}, "anthropic").sessionId).toBeUndefined();
});

test("session id: the JSON user_id form Claude Code 2.1.302 sends", () => {
  const json = JSON.stringify({ device_id: "d", account_uuid: "a", session_id: UUID });
  expect(identify({}, { metadata: { user_id: json } }, "anthropic").sessionId).toBe(UUID);
  expect(identify({ "x-claude-code-session-id": "abc" }, { metadata: { user_id: json } }, "anthropic").sessionId).toBe("abc");
  const long = JSON.stringify({ session_id: "s".repeat(200) });
  expect(identify({}, { metadata: { user_id: long } }, "anthropic").sessionId).toBe("s".repeat(128));
  // Neither form: the content hash decides, as with no user_id at all.
  const body = { system: "s", metadata: { user_id: "{not json" } };
  const neither = identify({}, body, "anthropic");
  expect(neither.sessionId).toBeUndefined();
  expect(neither.conversationId).toBe(identify({}, { system: "s" }, "anthropic").conversationId);
  expect(identify({}, { metadata: { user_id: JSON.stringify({ session_id: 7 }) } }, "anthropic").sessionId).toBeUndefined();
  expect(identify({}, { metadata: { user_id: json } }, "openai").sessionId).toBeUndefined();
});

test("a header sent twice counts as absent; values are cut at 128", () => {
  expect(identify({ "x-claude-code-session-id": ["a", "b"] }, {}, "anthropic").sessionId).toBeUndefined();
  expect(identify({ "x-claude-code-session-id": "a, b" }, {}, "anthropic").sessionId).toBeUndefined(); // node:http joins duplicates
  expect(identify({ "x-commons-project": ["a", "b"] }, {}, "anthropic").project).toBeUndefined();
  const long = "s".repeat(200);
  expect(identify({ "session-id": long }, {}, "openai").sessionId).toBe(long.slice(0, 128));
  expect(identify({ "x-commons-project": long }, {}, "openai").project).toBe(long.slice(0, 128));
});

test("client from user-agent: claude-cli/2.1.0 → claude_code 2.1.0; codex_exec/0.6 → codex; else other", () => {
  const cc = identify({ "user-agent": "claude-cli/2.1.0 (external, cli)" }, {}, "anthropic");
  expect([cc.client, cc.clientVersion]).toEqual(["claude_code", "2.1.0"]);
  const cx = identify({ "user-agent": "codex_exec/0.6" }, {}, "openai");
  expect([cx.client, cx.clientVersion]).toEqual(["codex", "0.6"]);
  const other = identify({ "user-agent": "curl/8.0" }, {}, "openai");
  expect([other.client, other.clientVersion]).toEqual(["other", undefined]);
  expect(identify({}, {}, "openai").client).toBe("other");
});

test("conversationId is stable for the same session id across different tools", () => {
  const h = { "x-claude-code-session-id": "abc" };
  const a = identify(h, { system: "s", tools: [{ name: "t1" }] }, "anthropic");
  const b = identify(h, { system: "s", tools: [{ name: "t2" }] }, "anthropic");
  expect(a.conversationId).toBe(b.conversationId);
  expect(a.conversationId).toMatch(/^cv_[A-Za-z0-9_-]{22}$/);
  expect(a.conversationKey).not.toBe(b.conversationKey);
  // Without a session id the key decides.
  const c = identify({}, { system: "s", tools: [{ name: "t1" }] }, "anthropic");
  const d = identify({}, { system: "s", tools: [{ name: "t2" }] }, "anthropic");
  expect(c.conversationId).toBe(identify({}, { system: "s", tools: [{ name: "t1" }] }, "anthropic").conversationId);
  expect(c.conversationId).not.toBe(d.conversationId);
  expect(c.conversationId).not.toBe(a.conversationId);
});

test("openai format takes system and developer messages as the system prompt", () => {
  const a = identify({}, { messages: [{ role: "system", content: "s" }, { role: "user", content: "hi" }] }, "openai");
  const b = identify({}, { messages: [{ role: "system", content: "s" }, { role: "user", content: "bye" }] }, "openai");
  const c = identify({}, { messages: [{ role: "developer", content: "other" }] }, "openai");
  expect(a.conversationKey).toBe(b.conversationKey);
  expect(a.conversationKey).not.toBe(c.conversationKey);
});

test("project: header, then working directory in system text, then undefined", () => {
  expect(identify({ "x-commons-project": "shop" }, {}, "anthropic").project).toBe("shop");
  expect(identify({ "x-commons-project": "shop" }, { system: "Working directory: /home/me/other" }, "anthropic").project).toBe("shop");
  expect(identify({}, { system: "…\nPrimary working directory: C:\\Users\\me\\proj\\shop\n…" }, "anthropic").project).toBe("shop");
  expect(identify({}, { system: "…\nWorking directory: /home/me/shop\n…" }, "anthropic").project).toBe("shop");
  expect(identify({}, { system: "…\r\nWorking directory: /home/me/shop/\r\n…" }, "anthropic").project).toBe("shop");
  expect(
    identify({}, { system: [{ type: "text", text: "a" }, { type: "text", text: "Working directory: /x/blocks" }] }, "anthropic").project,
  ).toBe("blocks");
  expect(identify({}, { messages: [{ role: "system", content: "Working directory: /x/oa" }] }, "openai").project).toBe("oa");
  expect(identify({}, { system: "no directory here" }, "anthropic").project).toBeUndefined();
  expect(identify({}, {}, "anthropic").project).toBeUndefined();
});

const CHAT: Matched = { name: "librechat", profile: { token: "t", mode: "chat", project: "personal", side_models: [] } };
const OWUI: Matched = { name: "openwebui", profile: { token: "t", mode: "chat", project: "personal", side_models: [], session_header: "x-openwebui-chat-id" } };
const oa = (...texts: string[]) => ({ model: "m", messages: texts.map((t, i) => ({ role: i % 2 ? "assistant" : "user", content: t })) });

test("chat identity: two chats with different first messages are two conversations; the same chat's later requests stay in one", () => {
  const a1 = identify({}, oa("plan a trip"), "openai", CHAT);
  const a2 = identify({}, oa("plan a trip", "ok", "make it four days"), "openai", CHAT);
  const b = identify({}, oa("name a cat"), "openai", CHAT);
  expect(a1).toMatchObject({ source: "chat", project: "personal", projectSource: "profile", conversationKey: chatKey([], undefined, "plan a trip") }); // OpenAI: system = the (no) system messages
  expect(a1.sessionId).toBeUndefined();
  expect(a2.conversationId).toBe(a1.conversationId);
  expect(b.conversationId).not.toBe(a1.conversationId);
  // without a profile both chats are one conversation (the M1 key over system and tools)
  expect(identify({}, oa("plan a trip"), "openai").conversationId).toBe(identify({}, oa("name a cat"), "openai").conversationId);
  // an agent profile: unchanged
  expect(identify({}, oa("plan a trip"), "openai", { name: "cc", profile: { token: "t", mode: "agent", side_models: [] } })).toEqual(identify({}, oa("plan a trip"), "openai"));
  // LibreChat's per-user id in metadata.user_id (Anthropic) or user (OpenAI) is not a session id: chats stay apart
  const meta = (text: string) => ({ model: "m", metadata: { user_id: "000000000000000000000001" }, user: "000000000000000000000001", messages: [{ role: "user", content: [{ type: "text", text }] }] });
  const [x, y] = [identify({}, meta("plan a trip"), "anthropic", CHAT), identify({}, meta("name a cat"), "anthropic", CHAT)];
  expect([x.source, x.sessionId]).toEqual(["chat", undefined]);
  expect(x.conversationId).not.toBe(y.conversationId);
  // a project header still wins over the profile's project
  expect(identify({ "x-commons-project": "trips" }, oa("plan a trip"), "openai", CHAT)).toMatchObject({ project: "trips", projectSource: "header" });
});

test("chat identity: session_header wins; images and files do not change the key; text is not stored, first_text_hash is", () => {
  const chatId = "72ad1633-0000-4000-8000-000000000001";
  const withHeader = identify({ "x-openwebui-chat-id": chatId }, oa("plan a trip"), "openai", OWUI);
  expect(withHeader).toMatchObject({ source: "chat_header", sessionId: chatId });
  expect(identify({ "x-openwebui-chat-id": chatId }, oa("something else entirely"), "openai", OWUI).conversationId).toBe(withHeader.conversationId);
  expect(identify({}, oa("plan a trip"), "openai", OWUI).source).toBe("chat");
  // the base session headers still count in chat mode
  expect(identify({ "session-id": "s1" }, oa("plan a trip"), "openai", CHAT)).toMatchObject({ source: "session_header", sessionId: "s1" });
  const text = identify({}, oa("plan a trip"), "openai", CHAT);
  const image = identify({}, { model: "m", messages: [{ role: "user", content: [{ type: "text", text: "plan a trip" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }] }, "openai", CHAT);
  const file = identify({}, { model: "m", messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", data: "QUJD" } }, { type: "text", text: "plan a trip" }] }] }, "anthropic", CHAT);
  expect(image.conversationId).toBe(text.conversationId);
  const anthropicText = identify({}, { model: "m", messages: [{ role: "user", content: [{ type: "text", text: "plan a trip" }] }] }, "anthropic", CHAT);
  expect(file.conversationKey).toBe(anthropicText.conversationKey);
  expect(JSON.stringify(text)).not.toContain("plan a trip");
  // first_text_hash is the server's: sha256 of the masked text, written to conversation_meta (test/server.test.ts)
});
