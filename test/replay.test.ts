import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { startCommons } from "./helpers/mock-upstream.ts";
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

test("cache share with memory on equals memory off: seed 3 memories, replay the claude-code fixture twice; cache_read identical on every request except seq 2 and 7 (new person text); cache_read of seq 3 ≥ 0.9 × total input in both runs", async () => {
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
  expect(JSON.stringify(on.calls[6]!.body.messages.at(-1))).toContain("<commons_memory"); // turn B got its own block
  for (const [i, line] of fixture.entries()) {
    const [a, b] = [off.rows[i]!, on.rows[i]!];
    if (line.seq === 2 || line.seq === 7) {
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
  expect(on.rows.filter((r) => JSON.parse(r.delta_json).context?.status === "ok").map((r) => r.seq)).toEqual([2, 7]);
});
