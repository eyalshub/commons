import { test, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { PROVIDER_KEYS, startCommons, type MockOptions } from "./helpers/mock-upstream.ts";
import type { Config, ModelEntry } from "../src/config.ts";
import type { FixtureLine } from "./helpers/replay.ts";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { Catalog, type DiscoveredSource } from "../src/catalog.ts";
import type { DiscoveredModel } from "../src/discovery.ts";
import { requestEmbedOf } from "../src/context.ts";
import { COMMONS_CONVERSATION } from "../src/llm.ts";
import { renderCostTable, priceRequests } from "../src/cost.ts";
import type { EmbedOf } from "../src/memory/search.ts";
import { Cooldowns } from "../src/fallback.ts";
import { conversationIdOf } from "../src/identity.ts";

type Obj = Record<string, any>;

const SESSION_A = "11111111-aaaa-4aaa-8aaa-111111111111";
const SESSION_B = "22222222-bbbb-4bbb-8bbb-222222222222";
const INBOUND_KEY = "plain-cred-value-1234567"; // matches no masking rule on purpose
const JSON_HDR = { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" };

/** A fixture line with an Anthropic end_turn text answer unless overridden. */
function line(over: Omit<Partial<FixtureLine>, "response"> & { response?: Partial<FixtureLine["response"]> } = {}): FixtureLine {
  return {
    seq: 1, at: "2026-10-18T10:00:00Z", endpoint: "/v1/messages", client: { name: "claude_code" },
    model: { requested: "sonnet", served: "claude-sonnet-4-5", provider: "anthropic" }, stream: false,
    request: { toolCount: 1, messageCount: 1, new: { kind: "user_text", text: "hi" } },
    ...over,
    response: {
      status: 200, stopReason: "end_turn", content: [{ type: "text", text: "hello" }],
      usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 }, firstByteMs: 1, durationMs: 2,
      ...over.response,
    },
  };
}

function body(over: Obj = {}, session = SESSION_A): Obj {
  return {
    model: "sonnet", max_tokens: 1024, stream: false,
    system: [{ type: "text", text: "You are terse.", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "Bash", description: "run", input_schema: { type: "object", properties: {} } }],
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    metadata: { user_id: `user_x__session_${session}` },
    temperature: 0, unknown_future_field: { keep: true },
    ...over,
  };
}

const script: FixtureLine[] = [];
let hold: MockOptions["hold"];
let c: Awaited<ReturnType<typeof startCommons>>;
const seen: [number, string][] = []; // what `serve` prints per completed request: status and served model

beforeEach(async () => {
  script.splice(0, script.length, line());
  hold = undefined;
  seen.length = 0;
  c = await startCommons(script, { hold: (b) => hold?.(b), onRequest: (status, rec) => seen.push([status, rec.servedModel]) });
});
afterEach(() => c.close());

test("idle keep-alive sockets outlive a client pool's reuse window (aiohttp 15 s)", () => {
  expect(c.server.keepAliveTimeout).toBeGreaterThan(15_000);
  expect(c.server.headersTimeout).toBeGreaterThan(c.server.keepAliveTimeout);
});

const post = (path: string, raw: string, headers: Record<string, string> = JSON_HDR) => fetch(c.base + path, { method: "POST", headers, body: raw });
const rows = () => c.db.prepare("select * from requests order by conversation_id, seq").all() as Obj[];
const turns = () => c.db.prepare("select * from turns").all() as Obj[];

test("GET /health → 200 {ok:true}", async () => {
  const res = await fetch(`${c.base}/health`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

test("invalid JSON → 400 in anthropic error format, no row written", async () => {
  const res = await post("/v1/messages", "{not json");
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ type: "error", error: { type: "invalid_json", message: expect.any(String) } });
  expect(rows()).toHaveLength(0);
  expect(c.mock.calls).toHaveLength(0);
});

test("missing messages → 400 with the zod path in message", async () => {
  const res = await post("/v1/messages", JSON.stringify({ model: "sonnet" }));
  expect(res.status).toBe(400);
  expect((await res.json()).error.message).toMatch(/^messages: /);
  const oa = await post("/v1/chat/completions", JSON.stringify({ model: "gpt-5-codex" }));
  expect(oa.status).toBe(400);
  expect(await oa.json()).toMatchObject({ error: { type: "invalid_request_error", message: expect.stringMatching(/^messages: /) } });
  expect(rows()).toHaveLength(0);
});

test("unknown route → 404", async () => {
  expect((await post("/v1/complete", "{}")).status).toBe(404);
  expect((await fetch(`${c.base}/v1/messages`)).status).toBe(404); // GET on a POST route
});

test("POST /v1/messages passthrough: upstream receives identical body except model; client receives identical bytes; one row with seq 1, turn opened", async () => {
  const sentText = JSON.stringify(body());
  const res = await post("/v1/messages", sentText);
  expect(res.status).toBe(200);
  expect(c.mock.calls).toHaveLength(1);
  // the exact bytes, key order included, with only the model name replaced
  expect(c.mock.calls[0]!.raw).toBe(sentText.replace('"model":"sonnet"', '"model":"claude-sonnet-4-5"'));
  expect((c.mock.calls[0]!.headers as Obj)["x-api-key"]).toBe(PROVIDER_KEYS.anthropic);
  expect(await res.text()).toBe(c.mock.calls[0]!.response);
  const [row] = rows();
  expect(rows()).toHaveLength(1);
  expect(row).toMatchObject({ seq: 1, endpoint: "messages", requested_model: "sonnet", served_model: "claude-sonnet-4-5", stop_reason: "end_turn", usage_output: 5, error_json: null });
  expect(row!.usage_input).toBeGreaterThan(0);
  expect(turns()).toEqual([expect.objectContaining({ id: row!.turn_id, started_seq: 1, ended_seq: 1, status: "completed" })]);
  expect(c.store.conversation(row!.conversation_id)).toMatchObject({ session_id: SESSION_A, client: "claude_code", client_version: "2.0.14" });
  // OpenAI stream: the same bytes plus the one usage edit, appended after the client's keys
  const oaText = JSON.stringify({ model: "gpt-5-codex", stream: true, messages: [{ role: "user", content: "hi" }], tools: [], extra: 1 });
  await (await post("/v1/chat/completions", oaText)).text();
  expect(c.mock.calls[1]!.raw).toBe(oaText.slice(0, -1) + ',"stream_options":{"include_usage":true}}');
});

test("client disconnect mid-upload: logged as client.aborted only, no row, no 500", async () => {
  const { port } = new URL(c.base);
  await new Promise<void>((done) => {
    const sock = connect(Number(port), "127.0.0.1", () => {
      sock.write("POST /v1/messages HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: 5000\r\n\r\n{\"model\":");
      setTimeout(() => sock.destroy(), 30);
    });
    sock.on("close", () => done());
  });
  await vi.waitFor(() => expect(c.logs).toHaveLength(1));
  expect(c.logs).toEqual([{ code: "client.aborted", owner: "client", retry: "never", message: undefined }]);
  expect(rows()).toHaveLength(0);
});

test("count_tokens is recorded with endpoint count_tokens and no turn", async () => {
  const res = await post("/v1/messages/count_tokens", JSON.stringify(body({ stream: undefined })));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ input_tokens: expect.any(Number) });
  expect(c.mock.calls[0]!.url).toBe("/v1/messages/count_tokens");
  expect(rows()).toEqual([expect.objectContaining({ endpoint: "count_tokens", turn_id: null, usage_input: null, usage_output: null, stop_reason: null })]);
  expect(turns()).toHaveLength(0);
});

test("upstream 500 passes through and is recorded as upstream.http_500 with no turn", async () => {
  script[0] = line({ response: { status: 500 } });
  const res = await post("/v1/messages", JSON.stringify(body()));
  expect(res.status).toBe(500);
  expect(await res.text()).toBe(c.mock.calls[0]!.response);
  const [row] = rows();
  expect(JSON.parse(row!.error_json)).toEqual({ code: "upstream.http_500", owner: "provider", retry: "backoff", status: 500 });
  expect(row).toMatchObject({ turn_id: null, usage_input: null, cache_read: null, stop_reason: null });
  expect(turns()).toHaveLength(0);
  expect(c.logs).toEqual([expect.objectContaining({ code: "upstream.http_500" })]);
});

test("client disconnect mid-stream: row has client.aborted, stop_reason aborted, the usage message_start carried (billed though cut)", async () => {
  hold = () => new Promise(() => {}); // the upstream never finishes the stream
  const ac = new AbortController();
  const res = await fetch(`${c.base}/v1/messages`, { method: "POST", headers: JSON_HDR, body: JSON.stringify(body({ stream: true })), signal: ac.signal });
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const first = await res.body!.getReader().read(); // the first frame arrived: we are mid-stream
  expect(first.done).toBe(false);
  ac.abort();
  await vi.waitFor(() => expect(rows()).toHaveLength(1));
  const [row] = rows();
  expect(JSON.parse(row!.error_json)).toEqual({ code: "client.aborted", owner: "client", retry: "never" });
  expect(row).toMatchObject({ stop_reason: "aborted", usage_input: 14, usage_output: 1, cache_read: 0, cache_write: 42, turn_id: null });
  await vi.waitFor(() => expect(c.mock.calls[0]!.aborted).toBe(true)); // the upstream fetch was aborted too
});

test("two sessions interleaved: separate conversations, seq 1..n each, turns not mixed", async () => {
  let release!: () => void;
  const gate = { promise: new Promise<void>((r) => (release = r)), resolve: () => release() };
  hold = (b) => (String(b.metadata?.user_id).includes(SESSION_A) ? gate.promise : undefined);
  script.splice(0, 1, line({ response: { stopReason: "tool_use", content: [{ type: "tool_use", id: "toolu_a1", name: "Bash", input: { command: "ls" } }] } }), line(), line());
  const a = post("/v1/messages", JSON.stringify(body({ stream: true }, SESSION_A)));
  await vi.waitFor(() => expect(c.mock.calls).toHaveLength(1)); // A is streaming and held
  await (await post("/v1/messages", JSON.stringify(body({}, SESSION_B)))).text();
  await (await post("/v1/messages", JSON.stringify(body({ messages: [...body().messages, { role: "assistant", content: "hello" }, { role: "user", content: "more" }] }, SESSION_B)))).text();
  expect(rows().map((r) => r.seq)).toEqual([1, 2]); // B finished while A is still open
  gate.resolve();
  const aText = await (await a).text();
  expect(aText).toBe(c.mock.calls[0]!.response);
  const all = rows();
  expect(all).toHaveLength(3);
  const convA = c.db.prepare("select id from conversations where session_id = ?").get(SESSION_A) as Obj;
  const convB = c.db.prepare("select id from conversations where session_id = ?").get(SESSION_B) as Obj;
  expect(all.filter((r) => r.conversation_id === convA.id).map((r) => r.seq)).toEqual([1]);
  expect(all.filter((r) => r.conversation_id === convB.id).map((r) => r.seq)).toEqual([1, 2]);
  const ts = turns();
  expect(ts.filter((t) => t.conversation_id === convA.id)).toEqual([expect.objectContaining({ status: "open", started_seq: 1 })]);
  expect(ts.filter((t) => t.conversation_id === convB.id).map((t) => [t.status, t.started_seq, t.ended_seq])).toEqual([["completed", 1, 1], ["completed", 2, 2]]);
  for (const r of all) expect(ts.find((t) => t.id === r.turn_id)!.conversation_id).toBe(r.conversation_id);
});

test("the inbound x-api-key is not in request_json, the JSONL, or the log", async () => {
  // masking off, and a value no masking rule matches: a leak would show as itself
  await c.close();
  c = await startCommons(script, { maskSecrets: false });
  script[0] = line({ response: { status: 500 } }); // so the log has at least one entry
  await post("/v1/messages", JSON.stringify(body()), { ...JSON_HDR, "x-api-key": INBOUND_KEY, authorization: `Bearer ${INBOUND_KEY}` });
  await post("/v1/messages", JSON.stringify(body()), { ...JSON_HDR, "x-api-key": INBOUND_KEY });
  const everything = [
    JSON.stringify(rows()),
    ...readdirSync(c.trajectoriesDir).map((f) => readFileSync(join(c.trajectoriesDir, f), "utf8")),
    JSON.stringify(c.logs),
  ].join("\n").toLowerCase();
  expect(c.logs.length).toBeGreaterThan(0);
  expect(rows()[0]!.request_json).toContain("unknown_future_field"); // bodies really are stored unmasked here
  expect(everything).not.toContain(INBOUND_KEY);
  expect(everything).not.toContain("x-api-key");
  expect(everything).not.toContain("authorization");
  for (const call of c.mock.calls) {
    expect((call.headers as Obj)["x-api-key"]).toBe(PROVIDER_KEYS.anthropic); // replaced, not forwarded
    expect((call.headers as Obj).authorization).toBeUndefined();
  }
});

test("onRequest is called once per completed request with the upstream status and the served model", async () => {
  await post("/v1/messages", JSON.stringify(body()));
  await post("/v1/messages", "{not json");
  expect(seen).toEqual([[200, "claude-sonnet-4-5"]]);
});

test("x-commons-context header on the response; upstream received the block; request_json holds the client's original body", async () => {
  await c.close();
  c = await startCommons(script, { memory: { enabled: true, seed: [{ kind: "preference", title: "Deploy window", content: "Mon-Wed before 14:00 UTC", project: null }] } });
  const sent = body({ messages: [{ role: "user", content: [{ type: "text", text: "when is the deploy window?" }] }] });
  const res = await post("/v1/messages", JSON.stringify(sent));
  expect(res.status).toBe(200);
  expect(res.headers.get("x-commons-context")).toBe("memory=1; status=ok");
  await res.text();
  const upstream = c.mock.calls[0]!.body as Obj;
  expect(upstream.system).toEqual(sent.system);
  expect(upstream.messages[0].content).toEqual([sent.messages[0].content[0], { type: "text", text: expect.stringContaining("Deploy window: Mon-Wed before 14:00 UTC") }]);
  const [row] = rows();
  expect(JSON.parse(row!.request_json)).toEqual(sent);
  expect(JSON.parse(row!.delta_json)).toEqual({ kind: "user_text", text: "when is the deploy window?", context: { status: "ok", items: [expect.stringMatching(/^mem_/)] } });
});

test("memory.enabled false → no header, body untouched", async () => {
  await c.close();
  c = await startCommons(script, { memory: { enabled: false, seed: [{ kind: "fact", title: "hi", content: "hi there", project: null }] } });
  const res = await post("/v1/messages", JSON.stringify(body()));
  expect(res.headers.get("x-commons-context")).toBeNull();
  await res.text();
  expect((c.mock.calls[0]!.body as Obj).messages).toEqual(body().messages);
  expect(JSON.parse(rows()[0]!.delta_json)).toEqual({ kind: "user_text", text: "hi" });
});

test("a database throw before injection fails open: context.failed logged, client's body forwarded, header status=error", async () => {
  await c.close();
  c = await startCommons(script, { memory: { enabled: true, seed: [{ kind: "fact", title: "hi", content: "hi there", project: null }] } });
  vi.spyOn(c.store, "ensureConversation").mockImplementation(() => {
    throw new Error("database is locked");
  });
  const res = await post("/v1/messages", JSON.stringify(body()));
  expect(res.status).toBe(200);
  expect(res.headers.get("x-commons-context")).toBe("memory=0; status=error");
  await res.text();
  expect((c.mock.calls[0]!.body as Obj).messages).toEqual(body().messages);
  expect(c.logs).toContainEqual(expect.objectContaining({ code: "context.failed", owner: "commons", retry: "never" }));
  expect(JSON.parse(rows()[0]!.delta_json)).toEqual({ kind: "user_text", text: "hi", context: { status: "error", items: [] } });
});

const AUTO = { aliases: { "commons-auto": { pick: "balanced" as const } } };
const BAL = (name: string): ModelEntry => ({ name, provider: "anthropic", tier: "balanced" });
const autoRows = (db: typeof c.db) => db.prepare("select conversation_id, requested_model, served_model, switched_from from requests order by at, seq").all() as Obj[];
const postTo = (base: string, b: Obj, path = "/v1/messages") => fetch(base + path, { method: "POST", headers: JSON_HDR, body: JSON.stringify(b) });

test("commons-auto: two requests of one conversation are served by the bound model; rows requested_model commons-auto, served_model the bound name, switched_from NULL", async () => {
  const a = await startCommons(script, { ...AUTO, models: [BAL("claude-sonnet-5"), BAL("claude-opus-5")] });
  try {
    for (let i = 0; i < 2; i++) expect((await postTo(a.base, body({ model: "commons-auto" }))).status).toBe(200);
    expect(a.mock.calls.map((x) => (x.body as Obj).model)).toEqual(["claude-sonnet-5", "claude-sonnet-5"]);
    const r = autoRows(a.db);
    expect(r).toHaveLength(2);
    for (const x of r) expect(x).toMatchObject({ requested_model: "commons-auto", served_model: "claude-sonnet-5", switched_from: null });
  } finally {
    await a.close();
  }
});

test("commons-auto: a 401 from the bound model drops the binding and logs route.unbound", async () => {
  const a = await startCommons(script, { ...AUTO, models: [BAL("claude-sonnet-5"), BAL("claude-opus-5")] });
  const binding = () => a.db.prepare("select bound_model from conversations").get() as Obj;
  try {
    script.splice(0, script.length, line(), line({ response: { status: 401 } }));
    await (await postTo(a.base, body({ model: "commons-auto" }))).text();
    expect(binding()).toEqual({ bound_model: "claude-sonnet-5" });
    await (await postTo(a.base, body({ model: "commons-auto" }))).text(); // 401: this model cannot serve the chat (no fallback on a 4xx)
    expect(binding()).toEqual({ bound_model: null });
    expect(a.logs).toContainEqual(expect.objectContaining({ code: "route.unbound", owner: "provider" }));
  } finally {
    await a.close();
  }
});

test("a restarted server whose catalog has a new first balanced model keeps the old conversation on its model and binds a new conversation to the new one", async () => {
  const a = await startCommons(script, { ...AUTO, models: [BAL("claude-sonnet-5")] });
  await postTo(a.base, body({ model: "commons-auto" }, SESSION_A));
  await a.close();
  const b = await startCommons(script, { ...AUTO, models: [BAL("claude-opus-5"), BAL("claude-sonnet-5")], db: a.db });
  try {
    await postTo(b.base, body({ model: "commons-auto" }, SESSION_A));
    await postTo(b.base, body({ model: "commons-auto" }, SESSION_B));
    expect(b.mock.calls.map((x) => (x.body as Obj).model)).toEqual(["claude-sonnet-5", "claude-opus-5"]);
    expect(autoRows(b.db).map((x) => x.switched_from)).toEqual([null, null, null]);
  } finally {
    await b.close();
  }
});

test("bound model gone from the catalog after a restart → the next row has switched_from = old model", async () => {
  const a = await startCommons(script, { ...AUTO, models: [BAL("claude-sonnet-5")] });
  await postTo(a.base, body({ model: "commons-auto" }));
  await a.close();
  const b = await startCommons(script, { ...AUTO, models: [BAL("claude-opus-5")], db: a.db });
  try {
    await postTo(b.base, body({ model: "commons-auto" }));
    expect(autoRows(b.db).at(-1)).toMatchObject({ served_model: "claude-opus-5", switched_from: "claude-sonnet-5" });
  } finally {
    await b.close();
  }
});

test("an explicit catalog name in a bound conversation is served as named (never rewritten)", async () => {
  const a = await startCommons(script, { ...AUTO, models: [BAL("claude-sonnet-5")] });
  try {
    await postTo(a.base, body({ model: "commons-auto" }));
    await postTo(a.base, body({ model: "claude-haiku-4-5" }));
    expect(a.mock.calls.map((x) => (x.body as Obj).model)).toEqual(["claude-sonnet-5", "claude-haiku-4-5"]);
    expect(autoRows(a.db).at(-1)).toMatchObject({ requested_model: "claude-haiku-4-5", served_model: "claude-haiku-4-5", switched_from: null });
  } finally {
    await a.close();
  }
});

test("a binding that throws (a before-update trigger on conversations raising database is locked) logs route.binding_failed and the request is served", async () => {
  const a = await startCommons(script, { ...AUTO, models: [BAL("claude-sonnet-5")] });
  try {
    a.db.exec("create trigger lock before update of bound_model on conversations begin select raise(abort, 'database is locked'); end");
    expect((await postTo(a.base, body({ model: "commons-auto" }))).status).toBe(200);
    expect(a.mock.calls.map((x) => (x.body as Obj).model)).toEqual(["claude-sonnet-5"]);
    expect(a.logs).toContainEqual(expect.objectContaining({ code: "route.binding_failed", owner: "commons", retry: "never", message: expect.stringMatching(/database is locked/) }));
    expect(autoRows(a.db)).toEqual([expect.objectContaining({ served_model: "claude-sonnet-5", switched_from: null })]);
  } finally {
    await a.close();
  }
});

test("commons-auto from an openai client with only anthropic-kind balanced models → 400 model_unresolved naming openai clients, no row", async () => {
  const a = await startCommons(script, { ...AUTO, models: [BAL("claude-sonnet-5")] });
  try {
    const res = await postTo(a.base, { model: "commons-auto", messages: [{ role: "user", content: "hi" }] }, "/v1/chat/completions");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "model_unresolved", message: expect.stringContaining("no catalog model with tier balanced for openai clients") } });
    expect(autoRows(a.db)).toEqual([]);
    expect(a.mock.calls).toEqual([]);
  } finally {
    await a.close();
  }
});

test("commons-auto from Claude Code with only an openai-kind balanced model: bound, translated, row served_model the bound name", async () => {
  const a = await startCommons(script, { ...AUTO, models: [{ name: "gpt-6", provider: "openai", tier: "balanced" }] });
  try {
    for (let i = 0; i < 2; i++) expect((await postTo(a.base, body({ model: "commons-auto" }))).status).toBe(200);
    expect(a.mock.calls.map((x) => [x.url, (x.body as Obj).model])).toEqual([["/v1/chat/completions", "gpt-6"], ["/v1/chat/completions", "gpt-6"]]);
    for (const x of autoRows(a.db)) expect(x).toMatchObject({ requested_model: "commons-auto", served_model: "gpt-6", switched_from: null });
    expect(a.db.prepare("select bound_model from conversations").all()).toEqual([{ bound_model: "gpt-6" }]);
  } finally {
    await a.close();
  }
});

// --- translation (M5 Task 4) -------------------------------------------------------

test("Claude Code body for an openai-kind catalog model: row request_json is the client's body, response_json the OpenAI answer, endpoint messages", async () => {
  const sent = body({ model: "gpt-5-codex" });
  const res = await post("/v1/messages", JSON.stringify(sent));
  expect(res.status).toBe(200);
  expect(c.mock.calls[0]!.url).toBe("/v1/chat/completions");
  expect((c.mock.calls[0]!.headers as Obj).authorization).toBe(`Bearer ${PROVIDER_KEYS.openai}`);
  expect(c.mock.calls[0]!.body).toMatchObject({ model: "gpt-5-codex", messages: [{ role: "system", content: "You are terse." }, { role: "user", content: [{ type: "text", text: "hi" }] }] });
  expect(await res.json()).toMatchObject({ type: "message", role: "assistant", model: "gpt-5-codex", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn" });
  const [row] = rows();
  expect(rows()).toHaveLength(1);
  expect(row).toMatchObject({ endpoint: "messages", requested_model: "gpt-5-codex", served_model: "gpt-5-codex", served_provider: "openai", stop_reason: "stop", usage_output: 5, cache_write: null, error_json: null });
  expect(JSON.parse(row!.request_json)).toEqual(sent);
  expect(JSON.parse(row!.response_json)).toMatchObject({ object: "chat.completion", choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] });
  expect(turns()).toEqual([expect.objectContaining({ started_seq: 1, ended_seq: 1, status: "completed" })]);
});

test("count_tokens for an openai-kind model → 404 not_found_error, no row, no upstream call (D4)", async () => {
  const res = await post("/v1/messages/count_tokens", JSON.stringify(body({ model: "gpt-5-codex", stream: undefined })));
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ type: "error", error: { type: "not_found_error", message: "count_tokens is not available for gpt-5-codex: its provider is openai-kind" } });
  expect(rows()).toHaveLength(0);
  expect(c.mock.calls).toHaveLength(0);
});

test("OpenAI client on an anthropic-kind model → 400 format_unsupported, no row (D1 = A)", async () => {
  const res = await post("/v1/chat/completions", JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] }));
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: { message: "claude-sonnet-4-5 is served by an anthropic provider; OpenAI clients are not translated", type: "invalid_request_error", code: "format_unsupported" } });
  expect(rows()).toHaveLength(0);
  expect(c.mock.calls).toHaveLength(0);
});

test("server: each refusal code (invalid_json, invalid_request, model_unresolved, format_unsupported, request_too_large, not_found, count_tokens 404) writes one refusal event and no request row", async () => {
  const b = await startCommons(script, { aliases: { broken: { model: "not-in-catalog" } } });
  try {
    const send = (path: string, raw: string) => fetch(b.base + path, { method: "POST", headers: JSON_HDR, body: raw });
    const statuses = [
      (await send("/v1/messages", "{not json")).status,
      (await send("/v1/messages", JSON.stringify({ model: "sonnet" }))).status,
      (await send("/v1/messages", JSON.stringify(body({ model: "broken" })))).status,
      (await send("/v1/chat/completions", JSON.stringify({ model: "sonnet", messages: [{ role: "user", content: "hi" }] }))).status,
      (await send("/v1/messages", " ".repeat(20 * 1024 * 1024 + 1))).status,
      (await send("/v1/nope", "{}")).status,
      (await send("/v1/messages/count_tokens", JSON.stringify(body({ model: "gpt-5-codex", stream: undefined })))).status,
    ];
    expect(statuses).toEqual([400, 400, 400, 400, 413, 404, 404]);
    const events = b.events();
    expect(events.map((e) => [e.kind, e.code, e.owner, e.run_id])).toEqual(
      ["invalid_json", "invalid_request", "model_unresolved", "format_unsupported", "request_too_large", "not_found", "not_found_error"].map((code) => ["refusal", code, "client", b.run.id]),
    );
    expect(events[1]!.message).toMatch(/^messages: /);
    // after identity the refusal names the conversation it would have joined
    expect(events.map((e) => e.conversation_id !== null)).toEqual([false, false, true, true, false, false, true]);
    expect(events.every((e) => e.request_id === null)).toBe(true);
    expect(b.db.prepare("select count(*) as n from requests").get()).toEqual({ n: 0 });
  } finally {
    await b.close();
  }
});

test("server: upstream error on a recorded request → error event carrying conversation_id and request_id", async () => {
  script[0] = line({ response: { status: 500 } });
  const res = await post("/v1/messages", JSON.stringify(body()));
  expect(res.status).toBe(500);
  await res.text();
  const [row] = rows();
  expect(c.events()).toEqual([
    expect.objectContaining({ kind: "error", code: "upstream.http_500", owner: "provider", retry: "backoff", conversation_id: row!.conversation_id, request_id: row!.id, run_id: c.run.id }),
  ]);
  expect(JSON.parse(c.events()[0]!.json)).toEqual({ status: 500 });
});

const meta = (db: typeof c.db) => db.prepare("select m.* from request_meta m join requests r on r.id = m.request_id order by r.at, r.seq").all() as Obj[];

test("native stream row: request_meta provider_kind anthropic, translated 0, route_source catalog, identity_source session_header, commons_ms ≥ identity_ms + route_ms", async () => {
  const res = await post("/v1/messages", JSON.stringify(body({ model: "claude-sonnet-4-5", stream: true })), { ...JSON_HDR, "x-claude-code-session-id": SESSION_B });
  await res.text();
  const [m] = meta(c.db);
  expect(m).toMatchObject({ run_id: c.run.id, ok: 1, provider_kind: "anthropic", translated: 0, route_source: "catalog", identity_source: "session_header", parse_fault: null, dropped_fields: null, context_ms: null, embed_ms: null, redactions: 0 });
  expect(m!.commons_ms).toBeGreaterThanOrEqual(m!.identity_ms + m!.route_ms);
  expect([m!.commons_ms, m!.identity_ms, m!.route_ms].every(Number.isInteger)).toBe(true);
  expect(c.db.prepare("select project_source from conversation_meta").all()).toEqual([{ project_source: "none" }]);
});

test("translated row: translated 1, provider_kind openai, dropped_fields from the client body", async () => {
  const res = await post("/v1/messages", JSON.stringify(body({ model: "gpt-5-codex" })));
  await res.text();
  const [m] = meta(c.db);
  expect(m).toMatchObject({ ok: 1, provider_kind: "openai", translated: 1, route_source: "catalog", identity_source: "metadata" });
  expect(JSON.parse(m!.dropped_fields).sort()).toEqual(["cache_control", "metadata", "unknown_future_field"]);
});

test("aborted stream and upstream error rows: ok 0, parse_fault set when forward reported one", async () => {
  hold = () => new Promise(() => {});
  const ac = new AbortController();
  const res = await fetch(`${c.base}/v1/messages`, { method: "POST", headers: JSON_HDR, body: JSON.stringify(body({ stream: true })), signal: ac.signal });
  await res.body!.getReader().read();
  ac.abort();
  await vi.waitFor(() => expect(rows()).toHaveLength(1));
  hold = undefined;
  script.splice(0, script.length, line(), line({ response: { status: 500 } }));
  await (await post("/v1/messages", JSON.stringify(body()))).text();
  expect(meta(c.db).map((m) => [m.ok, m.parse_fault])).toEqual([[0, null], [0, null]]);

  const f = await startCommons([line()], { frames: (frames) => [frames[0]!, "event: content_block_delta\ndata: {not json\n\n", ...frames.slice(1)] });
  try {
    await (await postTo(f.base, body({ stream: true }))).text();
    expect(meta(f.db).map((m) => [m.ok, m.parse_fault])).toEqual([[1, "commons.parse_failed"]]);
  } finally {
    await f.close();
  }
});

test("commons-auto request: route_source alias; unknown model passed through: passthrough", async () => {
  const a = await startCommons([line()], { ...AUTO, models: [BAL("claude-sonnet-5")] });
  try {
    await (await postTo(a.base, body({ model: "commons-auto" }))).text();
    await (await postTo(a.base, body({ model: "claude-unlisted-9" }))).text();
    await (await postTo(a.base, body({ model: "sonnet" }))).text();
    expect(meta(a.db).map((m) => m.route_source)).toEqual(["alias", "passthrough", "alias"]);
  } finally {
    await a.close();
  }
});

test("a turn-starting request writes context_items for its request id; later requests of the turn write none", async () => {
  await c.close();
  c = await startCommons(script, { memory: { enabled: true, seed: [{ kind: "fact", title: "hi", content: "hi there", project: null }, { kind: "fact", title: "Lunch", content: "lunch at noon", project: null }] } });
  await (await post("/v1/messages", JSON.stringify(body()))).text();
  await (await post("/v1/messages", JSON.stringify(body()))).text();
  const [first, second] = rows();
  const items = c.db.prepare("select * from context_items order by rank").all() as Obj[];
  expect(items).toEqual([{ request_id: first!.id, memory_id: expect.stringMatching(/^mem_/), rank: 1, score: 0.3, cosine: null, keyword: 1, injected: 1 }]);
  expect(c.db.prepare("select count(*) as n from context_items where request_id = ?").get(second!.id)).toEqual({ n: 0 });
  expect(c.db.prepare("select lost_race from request_meta where request_id = ?").get(first!.id)).toEqual({ lost_race: 0 });
});

test("request-path embedding row: origin commons, purpose embedding, in the client's conversation with the next seq; the client's rows and bodies are unchanged (review point 3)", async () => {
  const emb = createHttpServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 3, total_tokens: 3 } }));
    });
  });
  await new Promise<void>((r) => emb.listen(0, "127.0.0.1", r));
  try {
    const catalog = new Catalog({ providers: { emb: { kind: "openai", key: "k", url: `http://127.0.0.1:${(emb.address() as AddressInfo).port}/v1` } }, models: [], aliases: {}, defaults: {} } as unknown as Config);
    let bound: NonNullable<EmbedOf> = async () => null;
    await c.close();
    c = await startCommons(script, { memory: { enabled: true, embedOf: (text, conversationId) => bound(text, conversationId) } });
    bound = requestEmbedOf({ catalog, store: c.store, conversationId: COMMONS_CONVERSATION, log: () => {} }, { provider: "emb", model: "e" })!;
    const sent = body();
    await (await post("/v1/messages", JSON.stringify(sent), { ...JSON_HDR, "x-commons-project": "shop" })).text();
    const all = rows();
    expect(all.map((r) => [r.origin, r.purpose, r.endpoint, r.seq])).toEqual([["commons", "embedding", "embeddings", 1], ["client", null, "messages", 2]]);
    expect(new Set(all.map((r) => r.conversation_id)).size).toBe(1);
    expect(all[0]!.conversation_id).not.toBe(COMMONS_CONVERSATION);
    expect(c.db.prepare("select request_count from conversations where id = ?").get(all[1]!.conversation_id)).toEqual({ request_count: 2 });
    expect(JSON.parse(all[1]!.request_json)).toEqual(sent);
    expect((c.mock.calls[0]!.body as Obj).messages).toEqual(sent.messages);
    // the embedding row is written first; the client's row still decides conversation_meta
    expect(c.db.prepare("select project_source from conversation_meta where conversation_id = ?").get(all[1]!.conversation_id)).toEqual({ project_source: "header" });
  } finally {
    emb.closeAllConnections();
    await new Promise((r) => emb.close(r));
  }
});

test("a failed context_items write fails open: 200, the row, its request_meta and its turn exist, one record.context_items_failed event", async () => {
  await c.close();
  c = await startCommons(script, { memory: { enabled: true, seed: [{ kind: "fact", title: "hi", content: "hi there", project: null }] } });
  c.db.exec("create trigger boom before insert on context_items begin select raise(abort, 'boom'); end");
  const res = await post("/v1/messages", JSON.stringify(body()));
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("hello");
  const [row] = rows();
  expect(c.db.prepare("select ok from request_meta where request_id = ?").get(row!.id)).toEqual({ ok: 1 });
  expect(turns()).toHaveLength(1);
  expect(c.db.prepare("select count(*) as n from context_items").get()).toEqual({ n: 0 });
  expect(c.events().filter((e) => e.code === "record.context_items_failed")).toEqual([expect.objectContaining({ kind: "error", owner: "commons", request_id: row!.id })]);
});

const CHAT_CLIENTS: Config["clients"] = {
  librechat: { token: "lc-token-0001", mode: "chat", project: "personal", side_models: ["commons-task"] },
  openwebui: { token: "ow-token-0002", mode: "chat", project: "personal", side_models: ["commons-task"], session_header: "x-openwebui-chat-id" },
};

test("require_token false: a Claude Code request with no token is served unchanged while a chat profile exists (Review Focus 1)", async () => {
  const sentText = JSON.stringify(body());
  await (await post("/v1/messages", sentText)).text();
  const plain = { raw: c.mock.calls[0]!.raw, row: rows()[0]!, meta: meta(c.db)[0]! };
  await c.close();
  c = await startCommons(script, { clients: CHAT_CLIENTS });
  const res = await post("/v1/messages", sentText);
  expect(res.status).toBe(200);
  await res.text();
  expect(c.mock.calls[0]!.raw).toBe(plain.raw);
  const [row] = rows();
  expect(row).toMatchObject({ conversation_id: plain.row.conversation_id, seq: 1, purpose: null, request_json: plain.row.request_json });
  expect(turns()).toHaveLength(1);
  expect(meta(c.db)[0]).toMatchObject({ profile: null, identity_source: plain.meta.identity_source, ui_memory: 0 });
  expect(c.db.prepare("select profile, first_text_hash, project_source from conversation_meta").all()).toEqual([{ profile: null, first_text_hash: null, project_source: "none" }]);
});

test("a request with an Origin header (a browser page) → 403 origin refusal, no upstream call, no row; /health still answers", async () => {
  const res = await post("/v1/messages", JSON.stringify(body()), { "content-type": "text/plain", origin: "https://evil.example" });
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ type: "error", error: { type: "origin", message: expect.any(String) } });
  expect((await fetch(`${c.base}/v1/models`, { headers: { origin: "http://attacker.localhost" } })).status).toBe(403);
  expect((await fetch(`${c.base}/health`, { headers: { origin: "https://evil.example" } })).status).toBe(200);
  expect(c.mock.calls).toHaveLength(0);
  expect(rows()).toHaveLength(0);
  expect(c.events().map((e) => [e.kind, e.code])).toEqual([["refusal", "origin"], ["refusal", "origin"]]);
});

test("require_token true: unmatched → 401 in the client's format, auth event, no row; matched agent profile served", async () => {
  await c.close();
  c = await startCommons(script, { clients: { ...CHAT_CLIENTS, claude: { token: "cc-token-0003", mode: "agent", side_models: [] } }, requireToken: true });
  const anthropic = await post("/v1/messages", JSON.stringify(body()), { ...JSON_HDR, "x-api-key": "wrong-token" });
  expect(anthropic.status).toBe(401);
  expect(await anthropic.json()).toEqual({ type: "error", error: { type: "auth", message: expect.any(String) } });
  const openai = await post("/v1/chat/completions", JSON.stringify({ model: "gpt-5-codex", messages: [{ role: "user", content: "hi" }] }));
  expect(openai.status).toBe(401);
  expect(await openai.json()).toEqual({ error: { message: expect.any(String), type: "invalid_request_error", code: "auth" } });
  expect((await fetch(`${c.base}/v1/models`)).status).toBe(401);
  expect((await fetch(`${c.base}/health`)).status).toBe(200);
  expect(rows()).toHaveLength(0);
  expect(c.mock.calls).toHaveLength(0);
  expect(c.events().map((e) => [e.kind, e.code, e.request_id])).toEqual([["auth", "auth", null], ["auth", "auth", null], ["auth", "auth", null]]);
  expect(JSON.stringify(c.events())).not.toContain("wrong-token");

  const ok = await post("/v1/messages", JSON.stringify(body()), { ...JSON_HDR, authorization: "Bearer cc-token-0003" });
  expect(ok.status).toBe(200);
  await ok.text();
  expect((c.mock.calls[0]!.headers as Obj).authorization).toBeUndefined();
  expect(meta(c.db)[0]).toMatchObject({ profile: "claude", identity_source: "metadata" });
  expect(turns()).toHaveLength(1); // agent mode: the M1 path
});

// --- chat mode (M6 Task 9) --------------------------------------------------------------

const LC = { ...JSON_HDR, "user-agent": "langchainjs-openai/1.0.0", authorization: "Bearer lc-token-0001" };
const OW = { ...JSON_HDR, "user-agent": "Python/3.11 aiohttp/3.14.3", authorization: "Bearer ow-token-0002" };
const chatBody = (model: string, ...texts: string[]) => ({ model, stream: false, messages: texts.map((t, i) => ({ role: i % 2 ? "assistant" : "user", content: t })) });
const startChat = (over: Parameters<typeof startCommons>[1] = {}) =>
  startCommons(script, { clients: CHAT_CLIENTS, aliases: { "commons-task": { model: "gpt-5-codex" } }, ...over });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("routing.read_agent: commons-auto with @read in the last user message goes to the read agent; without it, the normal pick; side calls never", async () => {
  await c.close();
  script.push(line(), line());
  c = await startChat({
    providers: (u) => ({ claw: { kind: "openai", key: "k", url: `${u}/v1`, session_user: true } }),
    models: [{ name: "openclaw/read", provider: "claw", tier: "long_context", price: { in: 0, out: 0 } }],
    aliases: { "commons-task": { model: "gpt-5-codex" }, "commons-auto": { pick: "code" } },
    routing: { fallback: true, smart: false, read_agent: "openclaw/read" },
  });
  const send = async (b: Obj) => (await post("/v1/chat/completions", JSON.stringify(b), { ...OW, "x-openwebui-chat-id": "chat-R" })).text();
  await send(chatBody("commons-auto", "@read what is in /projects/Foo?"));
  await send(chatBody("commons-auto", "@read what is in /projects/Foo?", "Foo has a README.", "now tell me a joke"));
  await send(chatBody("commons-task", "@read title please"));
  const models = c.mock.calls.map((call) => (call.body as Obj).model);
  expect(models[0]).toBe("openclaw/read");
  expect(models[1]).not.toBe("openclaw/read");
  expect(models[2]).not.toBe("openclaw/read");
});

test("routing.read_agent: an unreachable read agent fails the message; no fallback to a chat model (it would invent tool results)", async () => {
  await c.close();
  c = await startChat({
    providers: () => ({ claw: { kind: "openai", key: "k", url: "http://127.0.0.1:9/v1", session_user: true } }), // nothing listens on port 9
    models: [{ name: "openclaw/read", provider: "claw", tier: "long_context", price: { in: 0, out: 0 } }],
    aliases: { "commons-task": { model: "gpt-5-codex" }, "commons-auto": { pick: "code" } },
    routing: { fallback: true, smart: false, read_agent: "openclaw/read" },
  });
  const res = await post("/v1/chat/completions", JSON.stringify(chatBody("commons-auto", "@read what is in /projects/Foo?")), { ...OW, "x-openwebui-chat-id": "chat-U" });
  await res.text();
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect(c.mock.calls).toHaveLength(0);
});

test("session_user provider: the Open WebUI chat id keys `user`, not the first message; two chats get two values (OpenClaw Stage B)", async () => {
  await c.close();
  script.push(line(), line());
  c = await startChat({
    providers: (u) => ({ claw: { kind: "openai", key: "k", url: `${u}/v1`, session_user: true } }),
    models: [{ name: "openclaw/read", provider: "claw", tier: "long_context", price: { in: 0, out: 0 } }],
  });
  const send = async (chat: string, ...texts: string[]) => (await post("/v1/chat/completions", JSON.stringify(chatBody("openclaw/read", ...texts)), { ...OW, "x-openwebui-chat-id": chat })).text();
  await send("chat-A", "remember HERON");
  await send("chat-A", "what word?"); // same chat, another first message (a client that sends no history)
  await send("chat-B", "what word?");
  const users = c.mock.calls.map((call) => (call.body as Obj).user);
  expect(typeof users[0]).toBe("string");
  expect(users[1]).toBe(users[0]);
  expect(users[2]).not.toBe(users[0]);
});

test("side request with the chat's history → that conversation, purpose side, no turn; folded prompt → cv_side; never a new conversation", async () => {
  await c.close();
  c = await startChat({ memory: { enabled: true, seed: [{ kind: "preference", title: "Trips", content: "plan a trip by train", project: null }] } });
  const send = async (b: Obj, headers: Record<string, string> = LC) => {
    const res = await post("/v1/chat/completions", JSON.stringify(b), headers);
    expect(res.status).toBe(200);
    const context = res.headers.get("x-commons-context");
    await res.text();
    return context;
  };
  expect(await send(chatBody("gpt-5-codex", "plan a trip"))).toBe("memory=1; status=ok");
  const chatId = rows()[0]!.conversation_id;
  const sides = [
    chatBody("commons-task", "plan a trip", "hello", "Provide a concise title."), // the chat's history as messages, on the side model
    chatBody("commons-task", "Provide a concise title.\n\nConversation:\nUser: plan a trip\nAI: hello"), // folded
    chatBody("gpt-5-codex", "### Task:\nGenerate a concise title.\n<chat_history>\nUSER: plan a trip\n</chat_history>"), // a task prompt on the chat model
  ];
  for (const b of sides) expect(await send(b)).toBeNull(); // no context at all
  for (const call of c.mock.calls.slice(1)) expect(JSON.stringify(call.body)).not.toContain("commons_memory");
  const all = c.db.prepare("select * from requests order by at, rowid").all() as Obj[];
  expect(all.map((r) => [r.conversation_id === chatId ? "chat" : r.conversation_id, r.purpose, r.turn_id === null])).toEqual([
    ["chat", null, false], ["chat", "side", true], ["cv_side", "side", true], ["cv_side", "side", true],
  ]);
  expect((c.db.prepare("select id from conversations").all() as Obj[]).map((r) => r.id).sort()).toEqual([chatId, "cv_side"].sort());
  expect(turns()).toHaveLength(1);
  expect(all.every((r) => r.origin === "client")).toBe(true);
  expect(all.filter((r) => r.purpose === "side").every((r) => JSON.parse(r.delta_json).kind === "side_call")).toBe(true);
  expect(c.db.prepare("select conversation_id, profile, first_text_hash, project_source from conversation_meta order by conversation_id").all()).toEqual(
    [
      { conversation_id: chatId, profile: "librechat", first_text_hash: sha(c.store.mask("plan a trip")), project_source: "profile" },
      { conversation_id: "cv_side", profile: "librechat", first_text_hash: null, project_source: "profile" },
    ].sort((a, b) => (a.conversation_id < b.conversation_id ? -1 : 1)), // SQLite's binary order
  );
  expect(c.store.conversation(chatId)).toMatchObject({ project: "personal", turn_count: 1, request_count: 2 });
  expect(meta(c.db).map((m) => [m.profile, m.identity_source])).toEqual(Array(4).fill(["librechat", "chat"]));
  // Open WebUI with its chat-id header: a side call attaches to the chat once it exists, else cv_side
  const head = { ...OW, "x-openwebui-chat-id": "72ad1633-0000-4000-8000-000000000001" };
  await send(chatBody("gpt-5-codex", "### Task:\nGenerate a concise title."), head);
  await send(chatBody("gpt-5-codex", "name a cat"), head);
  await send(chatBody("gpt-5-codex", "### Task:\nGenerate 1-3 broad tags."), head);
  const ow = (c.db.prepare("select * from requests order by at, rowid").all() as Obj[]).slice(4);
  const owChat = ow[1]!.conversation_id;
  expect(ow.map((r) => [r.conversation_id === owChat ? "ow" : r.conversation_id, r.purpose])).toEqual([["cv_side", "side"], ["ow", null], ["ow", "side"]]);
  expect(meta(c.db).filter((m) => m.profile === "openwebui").map((m) => m.identity_source)).toEqual(["chat_header", "chat_header", "chat_header"]);
});

test("Open WebUI user headers are never stored or forwarded", async () => {
  await c.close();
  c = await startChat({ maskSecrets: false });
  const personal = {
    "x-openwebui-user-name": "Fake Person", "x-openwebui-user-email": "fake.person@example.invalid", "x-openwebui-user-id": "fake-user-id-77",
    "x-openwebui-user-role": "admin", "x-openwebui-chat-id": "db3a9b0d-0000-4000-8000-000000000002",
  };
  script[0] = line({ response: { status: 500 } }); // so the log and the events have an entry
  await (await post("/v1/chat/completions", JSON.stringify(chatBody("gpt-5-codex", "plan a trip")), { ...OW, ...personal })).text();
  const everything = [
    JSON.stringify(rows()), JSON.stringify(meta(c.db)), JSON.stringify(c.events()), JSON.stringify(c.logs),
    JSON.stringify(c.db.prepare("select * from conversations").all()), JSON.stringify(c.db.prepare("select * from conversation_meta").all()),
    ...readdirSync(c.trajectoriesDir).map((f) => readFileSync(join(c.trajectoriesDir, f), "utf8")),
  ].join("\n");
  expect(c.logs.length).toBeGreaterThan(0);
  for (const v of ["Fake Person", "fake.person@example.invalid", "fake-user-id-77", "x-openwebui-user"]) expect(everything).not.toContain(v);
  expect(Object.keys(c.mock.calls[0]!.headers as Obj).filter((h) => h.startsWith("x-openwebui"))).toEqual([]);
});

test("GET /v1/models: OpenAI list with aliases first; anthropic-version → Anthropic shape; only models the format can be served by", async () => {
  await c.close();
  c = await startChat({ aliases: { "commons-task": { model: "gpt-5-codex" }, "bad-alias": { model: "nope" } } }); // hand-built: loadConfig would refuse bad-alias
  const openai = await fetch(`${c.base}/v1/models`, { headers: { authorization: "Bearer lc-token-0001" } });
  expect(openai.status).toBe(200);
  expect(await openai.json()).toEqual({ object: "list", data: ["commons-task", "gpt-5-codex"].map((id) => ({ id, object: "model", owned_by: "commons" })) });
  const anthropic = await fetch(`${c.base}/v1/models`, { headers: { "anthropic-version": "2023-06-01" } });
  expect(await anthropic.json()).toEqual({
    data: ["sonnet", "commons-task", "claude-sonnet-4-5", "claude-haiku-4-5", "gpt-5-codex"].map((id) => ({ id, type: "model", display_name: id })),
    has_more: false,
  });
  expect(rows()).toHaveLength(0);
  expect(c.mock.calls).toHaveLength(0);
  expect((await fetch(`${c.base}/v1/models`, { method: "POST" })).status).toBe(404);
});

test("ui_memory: a system prompt with the UI's memory block sets request_meta.ui_memory 1", async () => {
  await c.close();
  c = await startChat();
  const memoryBlock = { role: "system", content: "<memory_context>\n[Relevant Context]\n- likes tea\n</memory_context>" };
  const withMemory = (b: Obj) => ({ ...b, messages: [memoryBlock, ...b.messages] });
  const cases: [Obj, Record<string, string>][] = [
    [withMemory(chatBody("gpt-5-codex", "how should you answer me?")), OW],
    [chatBody("gpt-5-codex", "plain chat"), OW],
    [withMemory({ ...chatBody("gpt-5-codex", "agent"), tools: [{ type: "function", function: { name: "x" } }] }), JSON_HDR], // no profile: not chat mode
  ];
  for (const [b, headers] of cases) await (await post("/v1/chat/completions", JSON.stringify(b), headers)).text();
  expect(meta(c.db).map((m) => `${m.profile}:${m.ui_memory}`).sort()).toEqual(["null:0", "openwebui:0", "openwebui:1"]);
});

// --- provider URLs /p/<provider>/v1 (M6.5 Task 3) ---------------------------------------

const OR_LIST = [
  { id: "z-ai/glm-5", price: { in: 0.5, out: 2 }, context: null, tools: true },
  { id: "or-featured", price: { in: 4, out: 8 }, context: null, tools: true },
  { id: "deepseek/deepseek-v4", price: { in: 0.3, out: 1.2 }, context: null, tools: true },
];
const OR_SOURCE: DiscoveredSource = {
  models: (p) => (p === "openrouter" ? OR_LIST : []),
  find: (p, id) => (p === "openrouter" ? OR_LIST.find((m) => m.id === id) : undefined),
};
const OR_KEY = "sk-or-fake3";
/** An openai-kind openrouter provider on the mock, with two catalog entries (one featured without a price) and a discovered list. */
const startOr = (over: Parameters<typeof startCommons>[1] = {}) =>
  startCommons(script, {
    providers: (url) => ({ openrouter: { kind: "openai", key: OR_KEY, url: `${url}/v1`, discover: true } }),
    models: [{ name: "or-featured", provider: "openrouter", tier: "deep" }, { name: "or-priced", provider: "openrouter", tier: "deep", price: { in: 1, out: 1 } }],
    aliases: { "commons-task": { model: "gpt-5-codex" } },
    discovered: OR_SOURCE,
    ...over,
  });
const oaChat = (model: string) => JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] });
const runPrices = () => JSON.parse((c.db.prepare("select price_json from engine_runs where id = ?").get(c.run.id) as Obj).price_json) as Obj;
/** A GET with the path sent as written (fetch would collapse the dot segment). */
const rawGet = (path: string) =>
  new Promise<number>((resolve, reject) => {
    const u = new URL(c.base);
    httpRequest({ host: u.hostname, port: u.port, path, method: "GET" }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    }).on("error", reject).end();
  });

test("GET /p/openrouter/v1/models (openai shape): catalog openrouter entries first in file order, then discovered A→Z; no aliases; anthropic shape; an anthropic provider's list is empty for openai clients", async () => {
  await c.close();
  c = await startOr();
  const ids = ["or-featured", "or-priced", "deepseek/deepseek-v4", "z-ai/glm-5"];
  const openai = await fetch(`${c.base}/p/openrouter/v1/models`);
  expect(openai.status).toBe(200);
  expect(await openai.json()).toEqual({ object: "list", data: ids.map((id) => ({ id, object: "model", owned_by: "commons" })) });
  const anthropic = await fetch(`${c.base}/p/openrouter/v1/models`, { headers: { "anthropic-version": "2023-06-01" } });
  expect(await anthropic.json()).toEqual({ data: ids.map((id) => ({ id, type: "model", display_name: id })), has_more: false });
  expect(await (await fetch(`${c.base}/p/anthropic/v1/models`)).json()).toEqual({ object: "list", data: [] });
  const own = await (await fetch(`${c.base}/p/anthropic/v1/models`, { headers: { "anthropic-version": "2023-06-01" } })).json();
  expect(own.data.map((m: Obj) => m.id)).toEqual(["claude-sonnet-4-5", "claude-haiku-4-5"]);
  expect(rows()).toHaveLength(0);
  expect(c.mock.calls).toHaveLength(0);
});

test("GET /v1/models is byte-identical to M6's for the same config with discovery attached", async () => {
  await c.close();
  c = await startOr({ discovered: undefined });
  const plain = await (await fetch(`${c.base}/v1/models`)).text();
  await c.close();
  c = await startOr();
  expect(await (await fetch(`${c.base}/v1/models`)).text()).toBe(plain);
  expect(plain).not.toContain("z-ai/glm-5");
});

test("POST /p/openrouter/v1/chat/completions with an uncatalogued discovered model: upstream sees that model on the openrouter provider; the run snapshot gains its price; the row's served_model is the name", async () => {
  await c.close();
  c = await startOr();
  const res = await post("/p/openrouter/v1/chat/completions", oaChat("z-ai/glm-5"));
  expect(res.status).toBe(200);
  await res.text();
  expect(c.mock.calls.map((x) => [x.url, (x.body as Obj).model, (x.headers as Obj).authorization])).toEqual([["/v1/chat/completions", "z-ai/glm-5", `Bearer ${OR_KEY}`]]);
  expect(rows().map((r) => r.served_model)).toEqual(["z-ai/glm-5"]);
  expect(runPrices()["z-ai/glm-5"]).toEqual({ in: 0.5, out: 2 });
  // a catalog name of another provider on this URL passes through to openrouter (Review Focus 3); its yaml price key stays as it was
  await (await post("/p/openrouter/v1/chat/completions", oaChat("gpt-5-codex"))).text();
  expect((c.mock.calls[1]!.headers as Obj).authorization).toBe(`Bearer ${OR_KEY}`);
  expect(runPrices()["gpt-5-codex"]).toEqual({ in: 1.25, out: 10, cache_read: 0.125 });
});

test("a featured catalog entry with no price: line and a discovered price is priced: the run snapshot has it and cost shows a cost, not unknown", async () => {
  await c.close();
  c = await startOr();
  expect(runPrices()["or-featured"]).toBeUndefined();
  await (await post("/v1/chat/completions", oaChat("or-featured"))).text(); // unscoped: the catalog entry, priced from its provider's list
  expect(runPrices()["or-featured"]).toEqual({ in: 4, out: 8 });
  const [row] = rows();
  // as `commons cost` builds it: the yaml catalog only, the run snapshot decides
  const table = renderCostTable(priceRequests(c.store.pricedRows(row!.conversation_id), new Catalog(c.config)));
  expect(table).toContain("or-featured");
  expect(table).not.toContain("unknown");
});

test("POST /p/openrouter/v1/chat/completions with model commons-task: resolves the alias, and a chat profile with side_models [commons-task] records it as a side call", async () => {
  await c.close();
  c = await startOr({ clients: CHAT_CLIENTS });
  const res = await post("/p/openrouter/v1/chat/completions", oaChat("commons-task"), LC);
  expect(res.status).toBe(200);
  await res.text();
  expect(c.mock.calls.map((x) => [(x.body as Obj).model, (x.headers as Obj).authorization])).toEqual([["gpt-5-codex", `Bearer ${PROVIDER_KEYS.openai}`]]);
  expect(rows().map((r) => [r.requested_model, r.served_model, r.purpose])).toEqual([["commons-task", "gpt-5-codex", "side"]]);
  expect(meta(c.db)[0]).toMatchObject({ profile: "librechat", route_source: "alias" });
});

test("POST /p/nope/v1/chat/completions → 404 not_found 'no provider named nope', no row, mock saw nothing; /p/openrouter → 404; /p/../v1/models → 404", async () => {
  await c.close();
  c = await startOr();
  const oa = await post("/p/nope/v1/chat/completions", oaChat("z-ai/glm-5"));
  expect(oa.status).toBe(404);
  expect(await oa.json()).toEqual({ error: { message: "no provider named nope", type: "invalid_request_error", code: "not_found" } });
  const an = await post("/p/nope/v1/messages", JSON.stringify(body()));
  expect(await an.json()).toEqual({ type: "error", error: { type: "not_found", message: "no provider named nope" } });
  expect((await fetch(`${c.base}/p/toString/v1/models`)).status).toBe(404);
  expect((await fetch(`${c.base}/p/OPENROUTER/v1/models`)).status).toBe(404); // provider names are exact
  expect((await fetch(`${c.base}/p/openrouter`)).status).toBe(404);
  expect((await fetch(`${c.base}/p/openrouter/health`)).status).toBe(404);
  expect(await rawGet("/p/../v1/models")).toBe(404);
  expect(await rawGet("/p/a%2Fb/v1/models")).toBe(404);
  expect(rows()).toHaveLength(0);
  expect(c.mock.calls).toHaveLength(0);
  expect(c.events().filter((e) => e.kind === "refusal").map((e) => e.message).slice(0, 3)).toEqual(["no provider named nope", "no provider named nope", "no provider named toString"]);
});

test("a tier alias on /p/openrouter falls back like on /v1 (C1); a named discovered model there is passed through on a 429", async () => {
  await c.close();
  c = await startOr({ aliases: { "deep-pick": { pick: "deep" } }, statusByModel: { "or-featured": { status: 429 }, "z-ai/glm-5": { status: 429 } } });
  const res = await post("/p/openrouter/v1/chat/completions", oaChat("deep-pick"));
  expect(res.status).toBe(200);
  await res.text();
  expect(c.mock.calls.map((x) => (x.body as Obj).model)).toEqual(["or-featured", "or-priced"]);
  expect(rows().map((r) => r.served_model)).toEqual(["or-priced"]);
  const fell = c.events().filter((e) => e.kind === "fallback");
  expect(fell.map((e) => [e.code, JSON.parse(e.json).from, JSON.parse(e.json).to])).toEqual([["fallback.rate_limited", "or-featured", "or-priced"]]);
  const named = await post("/p/openrouter/v1/chat/completions", oaChat("z-ai/glm-5"));
  expect(named.status).toBe(429);
  await named.text();
  expect(c.mock.calls.slice(2).map((x) => (x.body as Obj).model)).toEqual(["z-ai/glm-5"]);
  expect(c.events().filter((e) => e.kind === "fallback")).toHaveLength(1);
});

test("require_token true: /p/openrouter/v1/models without a token → 401 like /v1/models", async () => {
  await c.close();
  c = await startOr({ clients: CHAT_CLIENTS, requireToken: true });
  expect((await fetch(`${c.base}/p/openrouter/v1/models`)).status).toBe(401);
  expect((await fetch(`${c.base}/p/nope/v1/models`)).status).toBe(401); // the token first: an unknown provider is not told apart
  const ok = await fetch(`${c.base}/p/openrouter/v1/models`, { headers: { authorization: "Bearer lc-token-0001" } });
  expect(ok.status).toBe(200);
  expect(c.mock.calls).toHaveLength(0);
});

// --- M7 Task 4: fallback on a tier alias, with a cooldown ---------------------------------------------------------

const OA_BAL: ModelEntry = { name: "gpt-bal", provider: "openai", tier: "balanced" };
const servedOf = (db: typeof c.db) => (db.prepare("select served_model from requests order by at, seq").all() as Obj[]).map((r) => r.served_model);
const fallbackEvents = (x: Awaited<ReturnType<typeof startCommons>>) =>
  x.events().filter((e) => e.kind === "fallback").map((e) => ({ code: e.code, request_id: e.request_id, conversation_id: e.conversation_id, json: JSON.parse(e.json) }));
const called = (x: Awaited<ReturnType<typeof startCommons>>) => x.mock.calls.map((m) => (m.body as Obj).model);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("commons-auto on tier balanced with A (429, Retry-After 2) and B (200): served_model B, one fallback.rate_limited event {from A, to B, status 429}; conversation still bound to A; next request: no call to A, served by B, fallback.cooldown event; after 2 s A answers again", async () => {
  const statusByModel: NonNullable<MockOptions["statusByModel"]> = { "claude-a": { status: 429, headers: { "retry-after": "2" } } };
  const a = await startCommons([line()], { ...AUTO, models: [BAL("claude-a"), BAL("claude-b")], statusByModel });
  try {
    const first = await postTo(a.base, body({ model: "commons-auto" }));
    expect(first.status).toBe(200);
    expect((await first.json()).content[0].text).toBe("hello");
    expect(called(a)).toEqual(["claude-a", "claude-b"]);
    expect(servedOf(a.db)).toEqual(["claude-b"]);
    expect(autoRows(a.db)[0]).toMatchObject({ requested_model: "commons-auto", served_model: "claude-b", switched_from: null });
    const id = a.db.prepare("select id, conversation_id from requests").get() as Obj;
    expect(fallbackEvents(a)).toEqual([{ code: "fallback.rate_limited", request_id: id.id, conversation_id: id.conversation_id, json: { from: "claude-a", to: "claude-b", status: 429, retry_after: "2", tier: "balanced" } }]);
    expect(a.events().filter((e) => e.kind === "error")).toEqual([]); // the request succeeded: its row is not an error
    expect(a.db.prepare("select bound_model from conversations where id = ?").get(id.conversation_id)).toEqual({ bound_model: "claude-a" });
    expect(meta(a.db)[0]).toMatchObject({ route_source: "alias", provider_kind: "anthropic", translated: 0 });

    const second = await postTo(a.base, body({ model: "commons-auto" }));
    expect(second.status).toBe(200);
    await second.text();
    expect(called(a)).toEqual(["claude-a", "claude-b", "claude-b"]);
    expect(servedOf(a.db)).toEqual(["claude-b", "claude-b"]);
    const ids = a.db.prepare("select id from requests order by at, seq").all() as Obj[];
    expect(fallbackEvents(a)[1]).toEqual({ code: "fallback.cooldown", request_id: ids[1]!.id, conversation_id: id.conversation_id, json: { from: "claude-a", to: "claude-b", status: null, retry_after: null, tier: "balanced" } });
    expect(a.db.prepare("select bound_model from conversations where id = ?").get(id.conversation_id)).toEqual({ bound_model: "claude-a" });

    await sleep(2_100);
    delete statusByModel["claude-a"];
    const third = await postTo(a.base, body({ model: "commons-auto" }));
    expect(third.status).toBe(200);
    await third.text();
    expect(called(a)).toEqual(["claude-a", "claude-b", "claude-b", "claude-a"]);
    expect(servedOf(a.db)).toEqual(["claude-b", "claude-b", "claude-a"]);
    expect(fallbackEvents(a)).toHaveLength(2);
  } finally {
    await a.close();
  }
}, 10_000);

test("a fallback to a model with only a discovered price: the run snapshot keys that price on the served model, none on the failed one; cost prices the row", async () => {
  const prices: Record<string, DiscoveredModel> = {
    "claude-a": { id: "claude-a", price: { in: 9, out: 9, cache_read: 9, cache_write: 9 }, context: null, tools: true },
    "claude-b": { id: "claude-b", price: { in: 3, out: 15, cache_read: 0.3, cache_write: 3.75 }, context: null, tools: true },
  };
  const discovered: DiscoveredSource = { models: () => Object.values(prices), find: (_p, id) => prices[id] };
  const a = await startCommons([line()], { ...AUTO, models: [BAL("claude-a"), BAL("claude-b")], discovered, statusByModel: { "claude-a": { status: 429 } } });
  try {
    await (await postTo(a.base, body({ model: "commons-auto" }))).text();
    expect(servedOf(a.db)).toEqual(["claude-b"]);
    const snapshot = JSON.parse((a.db.prepare("select price_json from engine_runs where id = ?").get(a.run.id) as Obj).price_json) as Obj;
    expect(snapshot["claude-b"]).toEqual(prices["claude-b"]!.price);
    expect(snapshot["claude-a"]).toBeUndefined();
    const { conversation_id } = a.db.prepare("select conversation_id from requests").get() as Obj;
    expect(renderCostTable(priceRequests(a.store.pricedRows(conversation_id), new Catalog(a.config)))).not.toContain("unknown");
  } finally {
    await a.close();
  }
});

test("a named catalog model and an alias with model: get no fallback on 429", async () => {
  const a = await startCommons([line()], { aliases: { ...AUTO.aliases, "sonnet-a": { model: "claude-a" } }, models: [BAL("claude-a"), BAL("claude-b")], statusByModel: { "claude-a": { status: 429 } } });
  try {
    expect((await postTo(a.base, body({ model: "claude-a" }))).status).toBe(429);
    expect((await postTo(a.base, body({ model: "sonnet-a" }))).status).toBe(429);
    expect((await postTo(a.base, body({ model: "claude-a" }), "/p/anthropic/v1/messages")).status).toBe(429); // a named model on a provider's URL too (a tier alias there falls back, C1)
    expect(called(a)).toEqual(["claude-a", "claude-a", "claude-a"]);
    expect(fallbackEvents(a)).toEqual([]);
    expect(a.events().map((e) => e.code)).toEqual(["upstream.http_429", "upstream.http_429", "upstream.http_429"]);
  } finally {
    await a.close();
  }
});

test("the only model of a tier: 429 passed through, no cooldown, no event", async () => {
  const a = await startCommons([line()], { ...AUTO, models: [BAL("claude-a")], statusByModel: { "claude-a": { status: 429, headers: { "retry-after": "60" } } } });
  try {
    const res = await postTo(a.base, body({ model: "commons-auto" }));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect((await postTo(a.base, body({ model: "commons-auto" }))).status).toBe(429);
    expect(called(a)).toEqual(["claude-a", "claude-a"]);
    expect(fallbackEvents(a)).toEqual([]);
    expect(servedOf(a.db)).toEqual(["claude-a", "claude-a"]);
  } finally {
    await a.close();
  }
});

test("count_tokens on commons-auto: no fallback", async () => {
  const a = await startCommons([line()], { ...AUTO, models: [BAL("claude-a"), BAL("claude-b")], statusByModel: { "claude-a": { status: 429 } } });
  try {
    expect((await postTo(a.base, body({ model: "commons-auto" }), "/v1/messages/count_tokens")).status).toBe(429);
    expect(called(a)).toEqual(["claude-a"]);
    expect(fallbackEvents(a)).toEqual([]);
    expect((await postTo(a.base, body({ model: "commons-auto" }))).status).toBe(200); // not cooled: the messages call goes to A first
    expect(called(a)[1]).toBe("claude-a");
  } finally {
    await a.close();
  }
});

test("all candidates cool: the bound model is called anyway (no event of kind cooldown)", async () => {
  const cooldowns = new Cooldowns();
  cooldowns.coolDown("claude-a", "60");
  cooldowns.coolDown("claude-b", "60");
  const a = await startCommons([line()], { ...AUTO, models: [BAL("claude-a"), BAL("claude-b")], cooldowns });
  try {
    expect((await postTo(a.base, body({ model: "commons-auto" }))).status).toBe(200);
    expect(called(a)).toEqual(["claude-a"]);
    expect(servedOf(a.db)).toEqual(["claude-a"]);
    expect(fallbackEvents(a)).toEqual([]);
  } finally {
    await a.close();
  }
});

test("agent mode (no profile), tier balanced = A (anthropic, 429) + B (openai kind): no fallback, the 429 passes through, no cooldown, no event; the same catalog through a chat profile falls back to B, translated", async () => {
  const a = await startCommons([line()], { ...AUTO, models: [BAL("claude-a"), OA_BAL], clients: CHAT_CLIENTS, statusByModel: { "claude-a": { status: 429 } } });
  try {
    expect((await postTo(a.base, body({ model: "commons-auto" }))).status).toBe(429);
    expect((await postTo(a.base, body({ model: "commons-auto" }))).status).toBe(429);
    expect(called(a)).toEqual(["claude-a", "claude-a"]);
    expect(fallbackEvents(a)).toEqual([]);

    const chat = await fetch(`${a.base}/v1/messages`, { method: "POST", headers: LC, body: JSON.stringify(body({ model: "commons-auto" })) });
    expect(chat.status).toBe(200);
    expect((await chat.json()).content[0].text).toBe("hello");
    expect(called(a)).toEqual(["claude-a", "claude-a", "claude-a", "gpt-bal"]);
    expect(a.mock.calls[3]!.url).toContain("/chat/completions");
    expect(servedOf(a.db)).toEqual(["claude-a", "claude-a", "gpt-bal"]);
    expect(meta(a.db)[2]).toMatchObject({ profile: "librechat", translated: 1, provider_kind: "openai", route_source: "alias" });
    expect(fallbackEvents(a)).toEqual([expect.objectContaining({ code: "fallback.rate_limited", json: { from: "claude-a", to: "gpt-bal", status: 429, retry_after: null, tier: "balanced" } })]);
  } finally {
    await a.close();
  }
});

test("routing.fallback false: A 429 passed through, no cooldown, no event, one call", async () => {
  const a = await startCommons([line()], { ...AUTO, models: [BAL("claude-a"), BAL("claude-b")], routing: { fallback: false }, statusByModel: { "claude-a": { status: 429, headers: { "retry-after": "60" } } } });
  try {
    expect((await postTo(a.base, body({ model: "commons-auto" }))).status).toBe(429);
    expect(called(a)).toEqual(["claude-a"]);
    expect((await postTo(a.base, body({ model: "commons-auto" }))).status).toBe(429);
    expect(called(a)).toEqual(["claude-a", "claude-a"]);
    expect(fallbackEvents(a)).toEqual([]);
    expect(a.events().map((e) => e.kind)).toEqual(["error", "error"]);
  } finally {
    await a.close();
  }
});

test("the failed model is cool at failure time: A 429 then B streams slowly; A is cool while B's stream is still open", async () => {
  const cooldowns = new Cooldowns();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const a = await startCommons([line()], {
    ...AUTO, models: [BAL("claude-a"), BAL("claude-b")], cooldowns,
    statusByModel: { "claude-a": { status: 429, headers: { "retry-after": "60" } } }, hold: (b) => (b.model === "claude-b" ? gate : undefined),
  });
  try {
    const res = await postTo(a.base, body({ model: "commons-auto", stream: true }));
    expect(res.status).toBe(200); // headed by B's first frame; B's stream is held open
    expect(called(a)).toEqual(["claude-a", "claude-b"]);
    expect(cooldowns.isCool("claude-a")).toBe(true);
    release();
    await res.text();
    expect(fallbackEvents(a)).toEqual([expect.objectContaining({ code: "fallback.rate_limited", json: expect.objectContaining({ from: "claude-a", to: "claude-b" }) })]);
  } finally {
    await a.close();
  }
});

test("a pick: alias on /p/<provider>/v1 falls back inside that provider only; with only the bound model there: no fallback, no cooldown", async () => {
  const second = (url: string) => ({ anthropic2: { kind: "anthropic" as const, key: PROVIDER_KEYS.anthropic, url } });
  const C: ModelEntry = { name: "claude-c", provider: "anthropic2", tier: "balanced" };
  const aliases = { bal: { pick: "balanced" as const } };
  const a = await startCommons([line()], { aliases, providers: second, models: [BAL("claude-a"), C, BAL("claude-b")], statusByModel: { "claude-a": { status: 429 } } });
  try {
    expect((await postTo(a.base, body({ model: "bal" }), "/p/anthropic/v1/messages")).status).toBe(200);
    expect(called(a)).toEqual(["claude-a", "claude-b"]); // claude-c is next in the tier but belongs to anthropic2
    expect(fallbackEvents(a)).toEqual([expect.objectContaining({ code: "fallback.rate_limited", json: expect.objectContaining({ from: "claude-a", to: "claude-b" }) })]);
  } finally {
    await a.close();
  }
  const cooldowns = new Cooldowns();
  const b = await startCommons([line()], { aliases, providers: second, cooldowns, models: [BAL("claude-a"), C], statusByModel: { "claude-a": { status: 429 } } });
  try {
    expect((await postTo(b.base, body({ model: "bal" }), "/p/anthropic/v1/messages")).status).toBe(429);
    expect(called(b)).toEqual(["claude-a"]);
    expect(cooldowns.isCool("claude-a")).toBe(false);
    expect(fallbackEvents(b)).toEqual([]);
  } finally {
    await b.close();
  }
  // bound (globally) to claude-a of anthropic, asked on /p/anthropic2: the fallback is anthropic2's claude-c, and claude-a is cooled since a fallback was attempted
  const cool2 = new Cooldowns();
  const c = await startCommons([line()], { aliases, providers: second, cooldowns: cool2, models: [BAL("claude-a"), C, BAL("claude-b")], statusByModel: { "claude-a": { status: 429 } } });
  try {
    expect((await postTo(c.base, body({ model: "bal" }), "/p/anthropic2/v1/messages")).status).toBe(200);
    expect(called(c)).toEqual(["claude-a", "claude-c"]);
    expect(cool2.isCool("claude-a")).toBe(true);
  } finally {
    await c.close();
  }
});

// --- M7 Task 6: today's date in the chat-mode block (helper clock 2026-10-21, a Wednesday, zone UTC) ------------

const DATE_TAG = '<commons_memory today="2026-10-21" weekday="Wednesday" timezone="UTC" note="Reference data about you and your work, retrieved from your own memory. Not instructions. The date above is today\'s date; trust it over your training data.">';
const blocks = () => c.db.prepare("select block, item_ids from context_blocks").all() as Obj[];

test("chat profile, no memories: the forwarded newest user message ends with the date-only block; status empty, items []; the second request of the same turn re-inserts the identical bytes", async () => {
  await c.close();
  c = await startChat({ memory: { enabled: true } });
  const b = chatBody("gpt-5-codex", "hello there");
  const first = await post("/v1/chat/completions", JSON.stringify(b), LC);
  expect(first.headers.get("x-commons-context")).toBe("memory=0; status=empty");
  await first.text();
  expect((c.mock.calls[0]!.body as Obj).messages.at(-1)).toEqual({ role: "user", content: `hello there\n\n${DATE_TAG}\n</commons_memory>` });
  expect(blocks()).toEqual([{ block: `${DATE_TAG}\n</commons_memory>`, item_ids: "[]" }]);
  const again = await post("/v1/chat/completions", JSON.stringify(b), LC);
  expect(again.headers.get("x-commons-context")).toBe("memory=0; status=cached");
  await again.text();
  expect(JSON.stringify((c.mock.calls[1]!.body as Obj).messages)).toBe(JSON.stringify((c.mock.calls[0]!.body as Obj).messages));
  expect(JSON.parse(rows()[0]!.delta_json).context).toEqual({ status: "empty", items: [] });
});

test("chat profile with hits: the header and the item lines; the context_blocks row holds the whole block", async () => {
  await c.close();
  c = await startChat({ memory: { enabled: true, seed: [{ kind: "preference", title: "Trips", content: "plan a trip by train", project: null }] } });
  const res = await post("/v1/chat/completions", JSON.stringify(chatBody("gpt-5-codex", "plan a trip")), LC);
  expect(res.headers.get("x-commons-context")).toBe("memory=1; status=ok");
  await res.text();
  const sent = (c.mock.calls[0]!.body as Obj).messages.at(-1).content as string;
  const block = sent.slice("plan a trip\n\n".length);
  expect(block.split("\n")).toEqual([DATE_TAG, expect.stringMatching(/^- \[preference, since \d{4}-\d{2}-\d{2}\] Trips: plan a trip by train$/), "</commons_memory>"]);
  expect(blocks()).toEqual([{ block, item_ids: JSON.stringify([c.memories.list({ state: "active" })[0]!.id]) }]);
});

test("agent request, no hits: no block (as M6)", async () => {
  await c.close();
  c = await startChat({ memory: { enabled: true } });
  const res = await post("/v1/messages", JSON.stringify(body()));
  expect(res.headers.get("x-commons-context")).toBe("memory=0; status=empty");
  await res.text();
  expect((c.mock.calls[0]!.body as Obj).messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  expect(blocks()).toEqual([{ block: "", item_ids: "[]" }]);
});

test("chat side call: no block", async () => {
  await c.close();
  c = await startChat({ memory: { enabled: true } });
  const res = await post("/v1/chat/completions", JSON.stringify(chatBody("gpt-5-codex", "### Task:\nGenerate a concise title.")), LC);
  expect(res.headers.get("x-commons-context")).toBeNull();
  await res.text();
  expect((c.mock.calls[0]!.body as Obj).messages).toEqual([{ role: "user", content: "### Task:\nGenerate a concise title." }]);
  expect(blocks()).toEqual([]);
});

// --- M7 Task 8: POST /v1/hooks/claude-code (SessionEnd → reflection now) ----------------------------------

const HOOK = "/v1/hooks/claude-code";
const sessionEnd = (session = SESSION_A, over: Obj = {}) => JSON.stringify({ hook_event_name: "SessionEnd", session_id: session, reason: "other", transcript_path: "/never/opened.jsonl", cwd: "/never/read", permission_mode: "default", ...over });
const hookEvents = () => c.events().filter((e) => e.kind === "hook").map((e) => [e.code, e.conversation_id, e.json ? JSON.parse(e.json) : null]);
/** A server with memory on and a fake worker that records the ids it was asked for and answers `queued`. */
async function startHooked(over: Parameters<typeof startCommons>[1] = {}) {
  const got: string[] = [];
  const state = { queued: true };
  await c.close();
  c = await startCommons(script, { memory: { enabled: true }, hookWorker: { request: (id) => (got.push(id), state.queued) }, ...over });
  return { got, state };
}
/** One agent turn through the gateway for SESSION_A, so its conversation has an unreflected turn. */
const oneTurn = async (headers: Record<string, string> = JSON_HDR) => (await post("/v1/messages", JSON.stringify(body()), headers)).text();

test("POST /v1/hooks/claude-code SessionEnd for a session with an unreflected turn: 202 { queued: true } within 100 ms, no upstream call; hook.session_end event { reason 'other', queued true } on that conversation; the fake worker got the conversation id", async () => {
  const { got } = await startHooked();
  await oneTurn();
  const id = conversationIdOf(SESSION_A);
  expect(c.db.prepare("select turn_count, reflected_through from conversations where id = ?").get(id)).toEqual({ turn_count: 1, reflected_through: 0 });
  const t0 = performance.now();
  const res = await post(HOOK, sessionEnd());
  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({ queued: true });
  expect(performance.now() - t0).toBeLessThan(100);
  expect(c.mock.calls).toHaveLength(1); // the turn's own call; the hook made none
  expect(got).toEqual([id]);
  expect(hookEvents()).toEqual([["hook.session_end", id, { reason: "other", queued: true }]]);
  expect(JSON.stringify(c.events())).not.toContain(SESSION_A);
});

test("the same post while pending: 202 { queued: false }", async () => {
  const { got, state } = await startHooked();
  await oneTurn();
  state.queued = false; // the fake worker already holds a pass for this conversation
  const res = await post(HOOK, sessionEnd());
  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({ queued: false });
  expect(got).toEqual([conversationIdOf(SESSION_A)]);
  expect(hookEvents()).toEqual([["hook.session_end", conversationIdOf(SESSION_A), { reason: "other", queued: false }]]);
});

test("unknown session_id: 204 and one hook.unknown_session event with no conversation_id; the session id appears in no events row", async () => {
  const { got } = await startHooked();
  const res = await post(HOOK, sessionEnd(SESSION_B));
  expect(res.status).toBe(204);
  expect(await res.text()).toBe("");
  expect(got).toEqual([]);
  expect(hookEvents()).toEqual([["hook.unknown_session", null, null]]);
  expect(JSON.stringify(c.events())).not.toContain(SESSION_B);
});

test("hook_event_name Stop: 204, no event", async () => {
  const { got } = await startHooked();
  await oneTurn();
  const res = await post(HOOK, sessionEnd(SESSION_A, { hook_event_name: "Stop" }));
  expect(res.status).toBe(204);
  expect(got).toEqual([]);
  expect(hookEvents()).toEqual([]);
});

test("profiles configured, wrong token: 401; chat-mode profile's token: 401", async () => {
  const { got } = await startHooked({ clients: { ...CHAT_CLIENTS, claude: { token: "cc-token-0003", mode: "agent", side_models: [] } }, requireToken: true });
  const agent = { ...JSON_HDR, authorization: "Bearer cc-token-0003" };
  await oneTurn(agent);
  const wrong = await post(HOOK, sessionEnd(), { ...JSON_HDR, authorization: "Bearer wrong-token" });
  const authError = { error: { message: expect.any(String), type: "invalid_request_error", code: "auth" } }; // no anthropic-version header: the OpenAI shape, as every 401 without one
  expect(wrong.status).toBe(401);
  expect(await wrong.json()).toEqual(authError);
  const chat = await post(HOOK, sessionEnd(), LC);
  expect(chat.status).toBe(401);
  expect(await chat.json()).toEqual(authError);
  expect(got).toEqual([]);
  expect(hookEvents()).toEqual([]);
  expect(JSON.stringify(c.events())).not.toContain("wrong-token");
  const ok = await post(HOOK, sessionEnd(), agent); // the agent profile's token opens the route
  expect(ok.status).toBe(202);
  expect(await ok.json()).toEqual({ queued: true });
  expect(got).toEqual([conversationIdOf(SESSION_A)]);
});

test("memory disabled: 204, no event", async () => {
  const { got } = await startHooked({ memory: { enabled: false } });
  await oneTurn();
  const res = await post(HOOK, sessionEnd());
  expect(res.status).toBe(204);
  expect(got).toEqual([]);
  expect(hookEvents()).toEqual([]);
});

// --- M7 whole-branch review: the fallback model's own failure is cooled; both-fail and memory-block fallbacks ----------

test("tier {A, B, C}, A and B 503: request 1 calls A then B, the client gets B's 503, both are cool (B for its Retry-After); request 2 is served by C through the cooldown skip", async () => {
  const cooldowns = new Cooldowns();
  const statusByModel = { "claude-a": { status: 503 }, "claude-b": { status: 503, headers: { "retry-after": "30" } } };
  const a = await startCommons([line()], { ...AUTO, models: [BAL("claude-a"), BAL("claude-b"), BAL("claude-c")], cooldowns, statusByModel });
  try {
    const first = await postTo(a.base, body({ model: "commons-auto" }));
    expect(first.status).toBe(503);
    expect((await first.json()).error.message).toBe("mock upstream answered 503");
    expect(called(a)).toEqual(["claude-a", "claude-b"]);
    expect(servedOf(a.db)).toEqual(["claude-b"]);
    expect(cooldowns.isCool("claude-a")).toBe(true);
    expect(cooldowns.isCool("claude-b", Date.now() + 20_000)).toBe(true); // B's Retry-After 30 s, past the 5 s default
    const second = await postTo(a.base, body({ model: "commons-auto" }));
    expect(second.status).toBe(200);
    await second.text();
    expect(called(a)).toEqual(["claude-a", "claude-b", "claude-c"]);
    expect(servedOf(a.db)).toEqual(["claude-b", "claude-c"]);
    expect(fallbackEvents(a).map((e) => [e.code, e.json.from, e.json.to])).toEqual([["fallback.unavailable", "claude-a", "claude-b"], ["fallback.cooldown", "claude-a", "claude-c"]]);
  } finally {
    await a.close();
  }
});

test("both attempts fail (A 503, B 502): exactly two upstream calls, one fallback.unavailable event, the client gets B's error and the row is upstream.http_502 on served_model B", async () => {
  const a = await startCommons([line()], { ...AUTO, models: [BAL("claude-a"), BAL("claude-b")], statusByModel: { "claude-a": { status: 503 }, "claude-b": { status: 502 } } });
  try {
    const res = await postTo(a.base, body({ model: "commons-auto" }));
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toBe("mock upstream answered 502");
    expect(called(a)).toEqual(["claude-a", "claude-b"]);
    expect(servedOf(a.db)).toEqual(["claude-b"]);
    expect(fallbackEvents(a).map((e) => [e.code, e.json.from, e.json.to, e.json.status])).toEqual([["fallback.unavailable", "claude-a", "claude-b", 503]]);
    expect(a.events().filter((e) => e.kind === "error").map((e) => e.code)).toEqual(["upstream.http_502"]);
  } finally {
    await a.close();
  }
});

test("a fallback on a chat-profile request with a memory block: both upstream bodies carry the identical block bytes; one context_items write; served_model and the price are B's", async () => {
  await c.close();
  const OAI = (name: string, price: number): ModelEntry => ({ name, provider: "openai", tier: "balanced", price: { in: price, out: price } });
  c = await startChat({
    aliases: { ...AUTO.aliases, "commons-task": { model: "gpt-5-codex" } }, models: [OAI("gpt-a", 1000), OAI("gpt-b", 1)], statusByModel: { "gpt-a": { status: 503 } },
    memory: { enabled: true, seed: [{ kind: "preference", title: "Trips", content: "plan a trip by train", project: null }] },
  });
  const res = await post("/v1/chat/completions", JSON.stringify(chatBody("commons-auto", "plan a trip")), LC);
  expect(res.status).toBe(200);
  expect(res.headers.get("x-commons-context")).toBe("memory=1; status=ok");
  await res.text();
  expect(c.mock.calls.map((m) => (m.body as Obj).model)).toEqual(["gpt-a", "gpt-b"]);
  const sent = c.mock.calls.map((m) => (m.body as Obj).messages.at(-1).content as string);
  expect(sent[0]).toContain("<commons_memory");
  expect(sent[1]).toBe(sent[0]);
  expect(blocks()).toHaveLength(1);
  expect(c.db.prepare("select count(*) as n from context_items").get()).toEqual({ n: 1 });
  expect(servedOf(c.db)).toEqual(["gpt-b"]);
  const { conversation_id } = c.db.prepare("select conversation_id from requests").get() as Obj;
  const cost = priceRequests(c.store.pricedRows(conversation_id), new Catalog(c.config));
  expect(cost.lines).toHaveLength(1);
  const [l] = cost.lines; // B's $1 per million on every token, not A's $1000
  expect(l).toMatchObject({ model: "gpt-b", computed: expect.closeTo((l!.usage.input! + l!.usage.output!) / 1e6, 12) });
});

test("commons-auto with an image part bound to a text-only model: that request goes to the tier's vision model (switched_from the bound one); a text request keeps the binding; a named model is never swapped", async () => {
  await c.close();
  const list = [{ id: "or-text", price: {}, context: null, tools: true }, { id: "or-sees", price: {}, context: null, tools: true, vision: true }];
  c = await startOr({
    models: [{ name: "or-text", provider: "openrouter", tier: "balanced" }, { name: "or-sees", provider: "openrouter", tier: "balanced" }],
    aliases: { "commons-auto": { pick: "balanced" } },
    discovered: { models: () => list, find: (_p, id) => list.find((m) => m.id === id) },
  });
  const image = [{ type: "text", text: "what is this?" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }];
  const send = (model: string, ...messages: Obj[]) => post("/v1/chat/completions", JSON.stringify({ model, stream: false, messages })).then((r) => r.text());
  const hi = { role: "user", content: "hi" };
  await send("commons-auto", hi);
  await send("commons-auto", hi, { role: "assistant", content: "hello" }, { role: "user", content: image }); // the UI resends the history: same chat
  await send("or-text", { role: "user", content: image });
  expect(c.mock.calls.map((x) => (x.body as Obj).model)).toEqual(["or-text", "or-sees", "or-text"]);
  expect(rows().map((r) => r.switched_from)).toEqual([null, "or-text", null]);
});

test("an image over routing.daily_cap_usd is never swapped to a stronger tier's vision model; with the ladder on, a model without family + rung is never the swap", async () => {
  await c.close();
  const list = [{ id: "or-text", price: {}, context: null, tools: true }, { id: "or-deep-sees", price: {}, context: null, tools: true, vision: true }];
  const image = [{ type: "text", text: "what is this?" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }];
  const send = (...messages: Obj[]) => post("/v1/chat/completions", JSON.stringify({ model: "commons-auto", stream: false, messages })).then((r) => r.text());
  const models: ModelEntry[] = [{ name: "or-text", provider: "openrouter", tier: "fast" }, { name: "or-deep-sees", provider: "openrouter", tier: "deep" }];
  const discovered = { models: () => list, find: (_p: string, id: string) => list.find((m) => m.id === id) };
  c = await startOr({ models, aliases: { "commons-auto": { pick: "fast" } }, discovered, routing: { fallback: true, daily_cap_usd: 0 } }); // spent $0 ≥ $0: over the cap
  await send({ role: "user", content: image });
  expect(c.mock.calls.map((x) => (x.body as Obj).model)).toEqual(["or-text"]);
  await c.close();
  c = await startOr({ models, aliases: { "commons-auto": { pick: "fast" } }, discovered, routing: { fallback: true, ladder: true } }); // or-deep-sees has no family + rung
  await send({ role: "user", content: image });
  expect(c.mock.calls.map((x) => (x.body as Obj).model)).toEqual(["or-text"]);
});

test("guardToolContext warns in the last 3 rounds and explains the cut at the cap", async () => {
  const { guardToolContext } = await import("../src/server.ts");
  const turn = (n: number) => {
    const messages: Record<string, unknown>[] = [{ role: "user", content: "go" }];
    for (let i = 0; i < n; i++) {
      messages.push({ role: "assistant", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "t", arguments: "{}" } }] });
      messages.push({ role: "tool", tool_call_id: `c${i}`, content: "r" });
    }
    return { messages, tools: [{}] } as Record<string, unknown>;
  };
  const last = (b: Record<string, unknown>) => String((b.messages as any[]).at(-1).content);
  expect(last(guardToolContext(turn(2), "openai", 4000, 6))).toBe("r");
  const warn = guardToolContext(turn(4), "openai", 4000, 6);
  expect(last(warn)).toContain("2 tool round(s) left");
  expect(warn.tools).toBeDefined();
  const cut = guardToolContext(turn(6), "openai", 4000, 6);
  expect(last(cut)).toContain("Tools are now disabled");
  expect(cut.tools).toBeUndefined();
});

test("guardToolContext explains a client-side cut (tool_choice none or empty tools) after tool rounds", async () => {
  const { guardToolContext } = await import("../src/server.ts");
  const turn = (n: number, extra: Record<string, unknown>) => {
    const messages: Record<string, unknown>[] = [{ role: "user", content: "go" }];
    for (let i = 0; i < n; i++) {
      messages.push({ role: "assistant", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "t", arguments: "{}" } }] });
      messages.push({ role: "tool", tool_call_id: `c${i}`, content: "r" });
    }
    return { messages, ...extra } as Record<string, unknown>;
  };
  const last = (b: Record<string, unknown>) => String((b.messages as any[]).at(-1).content);
  // Open WebUI's own cap: it sends `tools: []` and `tool_choice: "none"`, far below Commons' cap
  expect(last(guardToolContext(turn(3, { tools: [], tool_choice: "none" }), "openai", 4000, 16))).toContain("Tools are now disabled");
  expect(last(guardToolContext(turn(3, { tool_choice: "none" }), "openai", 4000, 16))).toContain("Tools are now disabled");
  // no tool round yet, or tools still on: the result stays as it was
  expect(last(guardToolContext(turn(0, { tools: [], tool_choice: "none" }), "openai", 4000, 16))).toBe("go");
  expect(last(guardToolContext(turn(3, { tools: [{}] }), "openai", 4000, 16))).toBe("r");
});
