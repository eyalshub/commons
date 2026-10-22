import { anthropicUsage, hasReasoning, stopReason } from "./anthropic.ts";

type Obj = Record<string, any>;

export type StreamTranslator = { feed(ev: Record<string, any> | "[DONE]"): string[] };

const frame = (type: string, data: Obj): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

/** OpenAI Chat stream events in, Anthropic SSE frames out (plan Task 3 sequence); `model` is the name the client sent. Dropped reasoning is named once in `dropped`. */
export function anthropicStream(model: string, dropped?: string[]): StreamTranslator {
  let id: string | null = null; // the message id, set by the first event
  let ended = false;
  let next = 0; // the next block index
  let open: { index: number; text: boolean } | null = null;
  const tools = new Map<unknown, number>(); // upstream tool_calls index (or id when there is none) → block index
  let last: unknown; // the key of the last tool call, for an entry with neither index nor id
  let finish: unknown = null;
  let usage: Obj | undefined;

  return {
    feed(ev) {
      if (ended) return [];
      const out: string[] = [];
      const close = () => {
        if (open) out.push(frame("content_block_stop", { index: open.index }));
        open = null;
      };
      const start = (block: Obj, text: boolean) => {
        close();
        open = { index: next++, text };
        out.push(frame("content_block_start", { index: open.index, content_block: block }));
        return open.index;
      };
      if (id === null) {
        id = "msg_" + ((ev === "[DONE]" ? undefined : ev.id) ?? "translated");
        out.push(frame("message_start", { message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }));
      }
      if (ev === "[DONE]") {
        ended = true;
        close();
        out.push(frame("message_delta", { delta: { stop_reason: stopReason(finish), stop_sequence: null }, usage: anthropicUsage(usage) }));
        out.push(frame("message_stop", {}));
        return out;
      }
      if (ev.error && typeof ev.error === "object") {
        ended = true;
        out.push(frame("error", { error: { type: "api_error", message: ev.error.message ?? JSON.stringify(ev.error) } }));
        return out;
      }
      const choice = ev.choices?.[0];
      const delta: Obj = choice?.delta ?? {};
      if (dropped && hasReasoning(delta) && !dropped.includes("reasoning")) dropped.push("reasoning");
      if (typeof delta.content === "string" && delta.content) {
        const index = open?.text ? open.index : start({ type: "text", text: "" }, true);
        out.push(frame("content_block_delta", { index, delta: { type: "text_delta", text: delta.content } }));
      }
      for (const t of delta.tool_calls ?? []) {
        // some OpenAI-compatible servers send no index: a new id is a new call, no id continues the last one
        const key = t.index ?? (t.id !== undefined ? "id:" + t.id : last);
        last = key;
        let index = tools.get(key);
        if (index === undefined) {
          index = start({ type: "tool_use", id: t.id ?? `toolu_${next}_${id}`, name: t.function?.name ?? "", input: {} }, false);
          tools.set(key, index);
        }
        const piece = t.function?.arguments;
        if (typeof piece === "string" && piece) out.push(frame("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: piece } }));
      }
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (ev.usage) usage = ev.usage;
      return out;
    },
  };
}
