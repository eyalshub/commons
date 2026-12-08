import { anthropicUsage, hasReasoning, stopReason } from "./anthropic.ts";

type Obj = Record<string, any>;

export type StreamTranslator = { feed(ev: Record<string, any> | "[DONE]"): string[] };

const frame = (type: string, data: Obj): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

/** OpenAI Chat stream events in, Anthropic SSE frames out (plan Task 3 sequence); `model` is the name the client sent. Dropped reasoning is named once in `dropped`.
 *  Text streams live. Every tool call is collected and emitted whole at `[DONE]` or the error frame (M7 §9), so interleaved parallel calls never write into a closed block. */
export function anthropicStream(model: string, dropped?: string[]): StreamTranslator {
  let id: string | null = null; // the message id, set by the first event
  let ended = false;
  let next = 0; // the next block index
  let open: number | null = null; // the open text block's index
  const calls = new Map<unknown, { id: string | undefined; name: string; args: string[] }>(); // upstream key → collected call, in upstream order
  let last: unknown; // the key of the last tool call, for an entry with neither index nor id
  let finish: unknown = null;
  let usage: Obj | undefined;

  return {
    feed(ev) {
      if (ended) return [];
      const out: string[] = [];
      const close = () => {
        if (open !== null) out.push(frame("content_block_stop", { index: open }));
        open = null;
      };
      /** every collected call, whole, in upstream order: start, one input_json_delta (skipped when empty), stop */
      const flush = () => {
        close();
        for (const call of calls.values()) {
          const index = next++;
          out.push(frame("content_block_start", { index, content_block: { type: "tool_use", id: call.id ?? `toolu_${index}_${id}`, name: call.name, input: {} } }));
          const json = call.args.join("");
          if (json) out.push(frame("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: json } }));
          out.push(frame("content_block_stop", { index }));
        }
        calls.clear();
      };
      if (id === null) {
        id = "msg_" + ((ev === "[DONE]" ? undefined : ev.id) ?? "translated");
        out.push(frame("message_start", { message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }));
      }
      if (ev === "[DONE]") {
        ended = true;
        const hasCalls = calls.size > 0;
        flush();
        out.push(frame("message_delta", { delta: { stop_reason: stopReason(finish, hasCalls), stop_sequence: null }, usage: anthropicUsage(usage) }));
        out.push(frame("message_stop", {}));
        return out;
      }
      if (ev.error && typeof ev.error === "object") {
        ended = true;
        flush();
        out.push(frame("error", { error: { type: "api_error", message: ev.error.message ?? JSON.stringify(ev.error) } }));
        return out;
      }
      const choice = ev.choices?.[0];
      const delta: Obj = choice?.delta ?? {};
      if (dropped && hasReasoning(delta) && !dropped.includes("reasoning")) dropped.push("reasoning");
      if (typeof delta.content === "string" && delta.content) {
        if (open === null) {
          open = next++;
          out.push(frame("content_block_start", { index: open, content_block: { type: "text", text: "" } }));
        }
        out.push(frame("content_block_delta", { index: open, delta: { type: "text_delta", text: delta.content } }));
      }
      for (const t of delta.tool_calls ?? []) {
        // some OpenAI-compatible servers send no index: a new id is a new call, no id continues the last one
        const key = t.index ?? (t.id !== undefined ? "id:" + t.id : last);
        last = key;
        let call = calls.get(key);
        if (!call) {
          call = { id: t.id, name: t.function?.name ?? "", args: [] };
          calls.set(key, call);
        }
        const piece = t.function?.arguments;
        if (typeof piece === "string" && piece) call.args.push(piece);
      }
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (ev.usage) usage = ev.usage;
      return out;
    },
  };
}
