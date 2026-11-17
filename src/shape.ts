import { textOf } from "./turns.ts";

/** What a request carries besides the conversation (M10.6 §3.1): its tool definitions and its system text, in UTF-8 bytes. */
export type RequestShape = { toolsOffered: number; toolsBytes: number; systemBytes: number; toolNames: string[] };

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/**
 * The shape of a client body, either format: Anthropic `system` (string or blocks) and OpenAI `system` / `developer` messages are joined by newlines;
 * tool names from Anthropic `name` or OpenAI `function.name`, sorted. Null for a non-object body; never throws.
 */
export function requestShape(body: unknown): RequestShape | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  try {
    const b = body as { tools?: unknown; system?: unknown; messages?: unknown };
    const tools = Array.isArray(b.tools) ? (b.tools as { name?: unknown; function?: { name?: unknown } }[]) : [];
    const messages = Array.isArray(b.messages) ? (b.messages as { role?: unknown; content?: unknown }[]) : [];
    const system = [
      ...(b.system === undefined ? [] : [textOf(b.system)]),
      ...messages.filter((m) => m?.role === "system" || m?.role === "developer").map((m) => textOf(m.content)),
    ].join("\n");
    return {
      toolsOffered: tools.length,
      toolsBytes: tools.length ? bytes(JSON.stringify(tools)) : 0,
      systemBytes: bytes(system),
      toolNames: tools.map((t) => t?.name ?? t?.function?.name).filter((n): n is string => typeof n === "string").sort(),
    };
  } catch {
    return null;
  }
}
