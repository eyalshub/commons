type Obj = Record<string, any>;
type Drop = (name: string) => void;

const blocks = (content: unknown): Obj[] => (Array.isArray(content) ? content : []);
const texts = (content: unknown, sep: string): string =>
  typeof content === "string" ? content : blocks(content).filter((b) => b.type === "text").map((b) => b.text).join(sep);

function imagePart(b: Obj): Obj | null {
  const s = b.source ?? {};
  if (s.type === "base64") return { type: "image_url", image_url: { url: `data:${s.media_type};base64,${s.data}` } };
  if (s.type === "url") return { type: "image_url", image_url: { url: s.url } };
  return null;
}

/** One Anthropic message → one or more OpenAI messages; depends on nothing but the message, so earlier messages translate the same as history grows. */
function message(m: Obj, drop: Drop): Obj[] {
  const unless = (kept: string[]) => blocks(m.content).forEach((b) => kept.includes(b.type) || drop(`block:${b.type}`));
  if (m.role === "assistant") {
    if (typeof m.content === "string") return [{ role: "assistant", content: m.content }];
    unless(["text", "tool_use"]);
    const text = texts(m.content, "");
    const calls = blocks(m.content)
      .filter((b) => b.type === "tool_use")
      .map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
    return [{ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) }];
  }
  if (m.role !== "user") return unless(["text"]), [{ role: m.role, content: texts(m.content, "\n") }];
  if (typeof m.content === "string") return [{ role: "user", content: m.content }];
  unless(["tool_result", "text", "image"]);
  const tools: Obj[] = [];
  const parts: Obj[] = [];
  for (const b of blocks(m.content)) {
    if (b.type === "tool_result") {
      tools.push({ role: "tool", tool_call_id: b.tool_use_id, content: (b.is_error ? "Error: " : "") + texts(b.content ?? "", "\n") });
      const images = blocks(b.content).map((i) => (i.type === "image" ? imagePart(i) : null)).filter((p) => p !== null);
      if (images.length) parts.push({ type: "text", text: `Image from tool result ${b.tool_use_id}:` }, ...images);
    } else if (b.type === "text") parts.push({ type: "text", text: b.text });
    else if (b.type === "image") {
      const p = imagePart(b);
      if (p) parts.push(p);
      else drop("block:image");
    }
  }
  return parts.length ? [...tools, { role: "user", content: parts }] : tools;
}

function toolChoice(c: Obj): unknown {
  if (c.type === "auto") return "auto";
  if (c.type === "any") return "required";
  if (c.type === "none") return "none";
  if (c.type === "tool") return { type: "function", function: { name: c.name } };
  return undefined;
}

const COPIED = new Set(["model", "messages", "system", "tools", "tool_choice", "max_tokens", "temperature", "top_p", "stop_sequences", "stream"]);
const hasCacheControl = (v: unknown): boolean =>
  Array.isArray(v) ? v.some(hasCacheControl) : !!v && typeof v === "object" && ("cache_control" in v || Object.values(v).some(hasCacheControl));

/**
 * An Anthropic Messages body as an OpenAI Chat body (plan Task 1 mapping). Pure; the input is not modified. `dropped` gets the unique names of
 * what did not survive: top-level keys, "cache_control", "block:<type>", "tool:<name>" (server tools); the output is the same with or without it.
 */
export function toOpenAIRequest(body: Record<string, unknown>, dropped?: string[]): Record<string, unknown> {
  const b = body as Obj;
  const drop: Drop = (name) => void (dropped && !dropped.includes(name) && dropped.push(name));
  if (dropped) {
    for (const k of Object.keys(b)) if (!COPIED.has(k)) drop(k);
    if (hasCacheControl([b.system, b.messages, b.tools])) drop("cache_control");
    for (const s of blocks(b.system)) if (s.type !== "text") drop(`block:${s.type}`);
    for (const t of blocks(b.tools)) if (!t.input_schema) drop(`tool:${t.name}`);
  }
  const out: Obj = {};
  if (b.model !== undefined) out.model = b.model;
  if (b.messages !== undefined || b.system !== undefined) {
    const system = texts(b.system, "\n");
    out.messages = [...(system ? [{ role: "system", content: system }] : []), ...blocks(b.messages).flatMap((m) => message(m, drop))];
  }
  const tools = blocks(b.tools)
    .filter((t) => t.input_schema)
    .map((t) => ({ type: "function", function: { name: t.name, ...(t.description !== undefined ? { description: t.description } : {}), parameters: t.input_schema } }));
  if (tools.length) out.tools = tools;
  if (b.tool_choice) {
    const choice = toolChoice(b.tool_choice);
    if (choice !== undefined) out.tool_choice = choice;
    if (b.tool_choice.disable_parallel_tool_use === true) out.parallel_tool_calls = false;
  }
  if (b.max_tokens !== undefined) out.max_tokens = b.max_tokens;
  if (b.temperature !== undefined) out.temperature = b.temperature;
  if (b.top_p !== undefined) out.top_p = b.top_p;
  if (b.stop_sequences !== undefined) out.stop = b.stop_sequences;
  if (b.stream !== undefined) out.stream = b.stream;
  return out;
}
