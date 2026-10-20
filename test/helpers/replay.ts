import type { ClientName } from "../../src/identity.ts";
import type { Usage } from "../../src/record.ts";
import type { Delta } from "../../src/turns.ts";

/** One line of a fixture file: the §12 trajectory line plus the `turn` annotation. */
export type FixtureLine = {
  seq: number;
  at: string;
  endpoint: "/v1/messages" | "/v1/chat/completions";
  client: { name: ClientName; version?: string; sessionId?: string };
  model: { requested: string; served: string; provider: string };
  stream: boolean;
  request: { systemTokens?: number; toolCount: number; messageCount: number; new: Delta };
  response: { status: number; stopReason: string | null; content: unknown[]; usage: Usage; costUsd?: number; firstByteMs: number; durationMs: number };
  error?: { code: string; owner: string; retry: string };
  turn?: "start" | "continue" | "end" | "side"; // fixture annotation the replay test asserts against
};

const TOOL_NAMES = { anthropic: ["Bash", "Edit", "Read", "Write", "Glob", "Grep"], openai: ["shell", "apply_patch"] };
const TITLE_PROMPT = "Write a five-word title for this conversation.";

function systemText(tokens: number): string {
  const head = "You are a coding agent working in a terminal.\nPrimary working directory: /home/dev/sync-tools\n";
  return head + "#".repeat(Math.max(0, tokens * 4 - head.length));
}

function tools(format: "anthropic" | "openai", count: number): unknown[] {
  return Array.from({ length: count }, (_, i) => {
    const name = TOOL_NAMES[format][i] ?? `tool_${i}`;
    const description = `Synthetic ${name} tool for the replay fixture.`;
    const schema = { type: "object", properties: { input: { type: "string" } } };
    return format === "anthropic" ? { name, description, input_schema: schema } : { type: "function", function: { name, description, parameters: schema } };
  });
}

/** Full request bodies for one conversation: each line's `new` on top of the history of earlier lines and their responses. */
export function rebuildRequests(fixture: FixtureLine[]): Record<string, unknown>[] {
  let history: unknown[] = [];
  return fixture.map((line) => {
    const openai = line.endpoint === "/v1/chat/completions";
    const format = openai ? "openai" : "anthropic";
    const { new: delta, systemTokens, toolCount } = line.request;
    const base: Record<string, unknown> = { model: line.model.requested, stream: line.stream };
    if (!openai) {
      base.max_tokens = 8192;
      if (line.client.sessionId) base.metadata = { user_id: `user_fixture_account__session_${line.client.sessionId}` };
    }
    if (delta.kind === "side_call") {
      return { ...base, ...(systemTokens && !openai ? { system: systemText(systemTokens) } : {}), messages: [{ role: "user", content: TITLE_PROMPT }] };
    }
    if (openai && systemTokens && history.length === 0) history = [{ role: "system", content: systemText(systemTokens) }];
    const added: unknown[] =
      delta.kind === "user_text"
        ? [{ role: "user", content: openai ? delta.text : [{ type: "text", text: delta.text }] }]
        : delta.kind === "tool_results"
          ? openai
            ? delta.results.map((r) => ({ role: "tool", tool_call_id: r.id, content: r.content }))
            : [{ role: "user", content: delta.results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: r.content })) }]
          : [];
    const messages = [...history, ...added];
    const body = {
      ...base,
      ...(!openai && systemTokens ? { system: systemText(systemTokens) } : {}),
      ...(toolCount ? { tools: tools(format, toolCount) } : {}),
      messages,
    };
    // a failed request adds nothing: its retry rebuilds the same body
    if (line.response.status === 200) history = [...messages, openai ? line.response.content[0] : { role: "assistant", content: line.response.content }];
    return body;
  });
}

const tokens = (s: string) => Math.ceil(s.length / 4);
const blocks = (b: Record<string, unknown>) => [b.tools, b.system, ...((b.messages as unknown[] | undefined) ?? [])].map((x) => JSON.stringify(x) ?? "null");

/**
 * The provider's prompt cache, simulated at block granularity: leading blocks equal to the previous
 * body's (same model) are `cache_read`; the rest is `cache_write`, except the last block, which is `input`.
 */
export function simulateCache(prev: Record<string, unknown> | undefined, body: Record<string, unknown>): { cache_read: number; cache_write: number; input: number } {
  const cur = blocks(body);
  const old = prev ? blocks(prev) : [];
  const last = cur.length - 1;
  let i = 0;
  while (i < last && i < old.length && cur[i] === old[i]) i++;
  const sum = (from: number, to: number) => cur.slice(from, to).reduce((n, s) => n + tokens(s), 0);
  return { cache_read: sum(0, i), cache_write: sum(i, last), input: tokens(cur[last] ?? "") };
}
