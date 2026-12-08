import { errorBody } from "../errors.ts";

/** An OpenAI `finish_reason` as an Anthropic `stop_reason`. Some compatible servers answer "stop" (or nothing) beside tool calls: the calls win, or the client would treat the turn as finished. */
export function stopReason(finish: unknown, hasToolCalls = false): string {
  if (hasToolCalls && (finish === "stop" || finish == null)) return "tool_use";
  if (finish === "length") return "max_tokens";
  if (finish === "tool_calls" || finish === "function_call") return "tool_use";
  if (finish === "content_filter") return "refusal";
  return "end_turn";
}

/** OpenAI usage in the Anthropic shape, for the client only (the record stores the provider's usage). */
export function anthropicUsage(u: Record<string, any> | undefined): { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number } {
  const cached = u?.prompt_tokens_details?.cached_tokens ?? 0;
  return { input_tokens: (u?.prompt_tokens ?? 0) - cached, output_tokens: u?.completion_tokens ?? 0, cache_read_input_tokens: cached, cache_creation_input_tokens: 0 };
}

const parseInput = (args: unknown): unknown => {
  try { return typeof args === "string" && args ? JSON.parse(args) : {}; } catch { return {}; }
};

/** Reasoning fields OpenAI-compatible servers send beside the answer; an Anthropic client gets none of them. */
export const hasReasoning = (m: Record<string, any> | undefined): boolean => !!(m?.reasoning || m?.reasoning_content || m?.reasoning_details);

/** An OpenAI Chat answer as an Anthropic message; `model` is the name the client sent. Reasoning fields are dropped (and named in `dropped`). */
export function toAnthropicMessage(body: Record<string, any>, model: string, dropped?: string[]): Record<string, unknown> {
  const choice = body.choices?.[0];
  const message = choice?.message ?? {};
  if (dropped && hasReasoning(message) && !dropped.includes("reasoning")) dropped.push("reasoning");
  const content: Record<string, unknown>[] = [];
  if (typeof message.content === "string" && message.content) content.push({ type: "text", text: message.content });
  for (const t of message.tool_calls ?? []) content.push({ type: "tool_use", id: t.id, name: t.function?.name, input: parseInput(t.function?.arguments) });
  return {
    id: "msg_" + (body.id ?? "translated"), type: "message", role: "assistant", model, content,
    stop_reason: stopReason(choice?.finish_reason, content.some((b) => b.type === "tool_use")), stop_sequence: null, usage: anthropicUsage(body.usage),
  };
}

const ERROR_TYPES: Record<number, string> = {
  400: "invalid_request_error", 401: "authentication_error", 403: "permission_error", 404: "not_found_error",
  413: "request_too_large", 429: "rate_limit_error", 503: "overloaded_error", 529: "overloaded_error",
};

/** An upstream OpenAI error body as the Anthropic error envelope, same status. */
export function toAnthropicError(status: number, raw: string): string {
  let message = raw.slice(0, 500);
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.error?.message === "string") message = parsed.error.message;
  } catch {}
  return errorBody("anthropic", status, ERROR_TYPES[status] ?? "api_error", message);
}
