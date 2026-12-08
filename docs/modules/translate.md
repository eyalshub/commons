# translate

## 1. What it does

Pure functions that let an Anthropic client (Claude Code) be served by an OpenAI-kind provider (D1 = A: this direction only).
`openai.ts` turns an Anthropic Messages body into an OpenAI Chat body; `anthropic.ts` turns an OpenAI Chat answer or error into the Anthropic shape; `stream.ts` turns OpenAI stream events into Anthropic SSE frames, one event at a time.
No I/O, no clock, no randomness: the same input always gives the same bytes, and each message translates on its own, so a growing history keeps a byte-identical prefix (Review Focus 1).

## 2. What it exports, and who uses it

From `src/translate/openai.ts`:
- `toOpenAIRequest(body: Record<string, unknown>, dropped?: string[]): Record<string, unknown>`: the plan's Task 1 mapping. M6 Task 3: `dropped` gets unique names of what did not survive: each top-level key not copied (`metadata`, `thinking`, `top_k`, `service_tier`, …), `cache_control` when any was seen in system, messages or tools, `block:<type>` per dropped content block type, `tool:<name>` per server tool (no `input_schema`); the output is identical with or without it. `forward.prepareBody(req, dropped?)` passes it through and `Captured.droppedFields` collects both directions. Output keys in the order `model, messages, tools, tool_choice, parallel_tool_calls, max_tokens, temperature, top_p, stop, stream`, each only when its source exists. The input is not modified. Used by `forward.prepareBody` (stage 2) and `llm.send` (stage 3).

From `src/translate/anthropic.ts`:
- `stopReason(finish: unknown): string`: `stop → end_turn`, `length → max_tokens`, `tool_calls | function_call → tool_use`, `content_filter → refusal`, anything else `end_turn`.
- `anthropicUsage(u: Record<string, any> | undefined): { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens }`: `input_tokens = prompt_tokens − cached_tokens`; zeros when usage is missing. Client-facing only.
- `hasReasoning(message)`: `reasoning`, `reasoning_content` or `reasoning_details` present (M6).
- `toAnthropicMessage(body: Record<string, any>, model: string, dropped?: string[]): Record<string, unknown>` (M6: pushes `reasoning` once when the answer carried reasoning fields): `{ id: "msg_" + (id ?? "translated"), type, role, model, content, stop_reason, stop_sequence: null, usage }`; a text block when the content is a non-empty string, then one `tool_use` per tool call (ids unchanged).
- `toAnthropicError(status: number, raw: string): string`: `errorBody("anthropic", status, type, message)` with the type taken from the status (400, 401, 403, 404, 413, 429, 503/529, else `api_error`).
- Used by `forward` (stage 2) on the non-SSE path.

From `src/translate/stream.ts`:
- `type StreamTranslator = { feed(ev: Record<string, any> | "[DONE]"): string[] }`
- `anthropicStream(model: string, dropped?: string[]): StreamTranslator`: one per response (M6: pushes `reasoning` once when a delta carries reasoning; frames unchanged). `feed` takes one event parsed as `forward` parses it and returns complete frames `event: <type>\ndata: <json>\n\n` in the plan's pinned order: `message_start`; then blocks (start → deltas → stop, indexes 0, 1, 2…, one open at a time); then `message_delta` and `message_stop`, but only on `[DONE]`. **Text streams live; every tool call is collected** (M7 §9): text deltas open and feed a text block as they arrive, while each tool call, the first included, is collected under its key (upstream `index`, else `id:` + id, else the last key) with its id, name and argument pieces, and nothing of it is written while the stream runs. At `[DONE]`, or on an upstream `error` object, the open text block is closed and every collected call is emitted whole in upstream order: `content_block_start` (`tool_use` with its id and name, `input: {}`), one `content_block_delta` (`input_json_delta` with the joined arguments, skipped when they are empty), `content_block_stop`; then `message_delta` and `message_stop` (or the `error` frame, which ends the stream). No tool id is ever sent twice, and every emitted call carries its complete arguments whatever the interleaving with other calls or with text. Tool calls do not run before `message_stop`, so emitting them at the end costs no latency a client can see. Used by `forward` (stage 2) on the SSE path.

## 3. Decisions not in the plan, and why

- **Result images keep their position in the user message.** The plan names the "Image from tool result <id>:" part but not where it goes relative to the user's own text and image blocks. The user parts are built in source block order: a `tool_result`'s images go where that result was, and the user's own blocks go where they were. This needs no reordering and stays deterministic.
- **`messages` is emitted when the body has `messages` or `system`**, so a body with only `system` still carries its system message.
- **An unknown `tool_choice.type` emits no `tool_choice` key.** `disable_parallel_tool_use: true` still maps to `parallel_tool_calls: false`.
- **A `tool_result` without `content`** becomes `""` (or `"Error: "` when `is_error` is true).
- **`toAnthropicError` cuts `raw` to 500 characters** when it is not JSON, and also when it is JSON without a string `error.message`.
- **Stream: an `input_json_delta` is emitted only when the joined `arguments` are non-empty.** OpenAI's first tool chunk usually carries `arguments: ""`; a call whose pieces are all empty gets start and stop only.
- **Stream: in the generated id `toolu_<n>_<message id>`, `n` is the block index the call is emitted at and the message id is the Anthropic `msg_…` id**, the same one `message_start` sent (for example `toolu_1_msg_chatcmpl_s`). A tool call without `function.name` starts with `name: ""`.
- **Stream: the `error` frame's message** is `error.message`, or the error object as JSON when there is none.
- **A `tool_use` without `input` sends `arguments: "{}"`** (review round 1). It never sends a missing key.
- **Stream: a tool call entry with no `index`** is keyed by its `id`, so a new id is a new call. An entry with neither `index` nor `id` continues the last call (review round 1). Some OpenAI-compatible servers, such as older Ollama builds, send no index.
- **Stream: the open text block is closed before the `error` frame too** (M7). The spec asks for the same close-and-flush on `[DONE]` and on the error frame; forward's assembler takes a `content_block_stop` before `error` without a parse fault.
- **The message id uses `?? "translated"` on both the stream and JSON paths**, so an empty upstream id gives `msg_` on both (review round 1).
- **The last Task 3 test needs forward's assembler and runs without exporting it.** It calls `forward()` against a local `node:http` upstream of kind `anthropic` that sends the translated frames. `Captured.responseBody`, which is the private assembler's output, must equal `toAnthropicMessage` of the same answer. Nothing was deferred to stage 2.

## 4. How to test

```bash
npx vitest run test/translate.test.ts
```

A passing run ends with every test file passed (counts change; the suite is the reference). Task 1 tests run on the requests rebuilt from the fixtures; Task 3 tests use hand-built streams, including interleaved parallel calls (`A,B,A,text,B,A`), three parallel calls and one call in three pieces. `npm run typecheck` and `npm run check` print nothing beyond the npm script header, and so does the no-build import check:

```bash
node -e "import('./src/translate/openai.ts').then(()=>import('./src/translate/anthropic.ts')).then(()=>import('./src/translate/stream.ts'))"
```

The Task 1 tests run on the requests rebuilt from `fixtures/claude-code-loop.jsonl` (`rebuildRequests`). The Task 3 tests use hand-built events in the mock's `openaiFrames` shape. Only the last test opens a socket, on `127.0.0.1`.

## 5. Known limits

- **Dropped, never translated:** `thinking` / `redacted_thinking` blocks and the `thinking` parameter, every `cache_control`, `metadata`, `top_k`, `service_tier`, and OpenAI `reasoning` / `reasoning_content` in answers and deltas. User blocks other than `text`, `image` and `tool_result` (for example `document`) are dropped too, and so are `tool_result` blocks other than text and image.
- **Images inside a `tool_result`** are moved into the user message that follows the tool messages, after the text part `Image from tool result <id>:`. The tool message carries only the text.
- **`is_error: true`** becomes an `Error: ` prefix on the tool message. OpenAI has no error flag.
- **Server tools** (tools without `input_schema`, such as `web_search`) are dropped. When none are left, there is no `tools` key.
- **`cache_creation_input_tokens` is always 0 to the client.** OpenAI reports no cache writes, and the record keeps the provider's own usage.
- **A tool call without an id gets a generated one** (`toolu_<n>_<message id>`). The record's summary, which forward builds from the provider frames, does not have it, so the join for that call is lost.
- **An assistant message with no text and no `tool_use`** (for example one holding only `thinking`) becomes `{ role: "assistant", content: null }` with no `tool_calls`. Some OpenAI-compatible servers reject that message.
- **`n > 1` is not handled**: only `choices[0]` is read.
- **A stream that dies before `[DONE]` loses its collected tool calls.** They are held until the terminal frame, so the client gets the text frames that arrived and nothing of any tool call (before M7 it got the partial tool frames, equally unusable). `forward` records `upstream.stream_closed` as before.
- **Tool calls beside `finish_reason` `stop` or none** (seen from some OpenAI-compatible servers) give `stop_reason: tool_use`, in the message and in the stream; with `length` or `content_filter` the finish reason still wins. Without it the client would read the turn as finished.
- **Malformed tool-call arguments** (not valid JSON) become `input: {}` in a non-streamed answer, silently: no `parse_fault`, no event. A stream passes the collected text through as `partial_json` unchanged, so the client sees the broken JSON. The two paths disagree and neither is recorded.
- **`message.refusal`** (OpenAI's refusal text, with `content: null`) is dropped and not named in `dropped_fields`: the client gets an empty answer with `end_turn`.
- **`stop_sequence` is always null**, because OpenAI does not say which stop string matched.
- **Tool arguments are re-serialized** with `JSON.stringify(input)` in the client's key order. Two clients that send equal inputs with different key orders get different bytes.

## 6. What the next stage needs to know

- `toOpenAIRequest` copies `model` and `stream`. `prepareBody` still has to set `model`, `stream_options.include_usage` and OpenRouter's `usage.include` on the translated body, as for passthrough.
- Create one `anthropicStream(req.body.model)` per response and pass every parsed event to it, including `"[DONE]"`. Write each returned frame to the sink immediately. If the stream dies before `[DONE]`, nothing closes: there is no `content_block_stop` and no `message_stop`, which Review Focus 3 requires, and the collected tool calls are never sent. The tool_use frames all arrive in the `[DONE]` batch, so a client sees the whole text first and then every tool block at once.
- `toAnthropicMessage` and `anthropicUsage` produce what the client sees. The row must keep the provider's own usage and answer from forward's assembler (provider kind).
- `toAnthropicError` only reshapes the body. Status and `retry-after` pass through as they do today.
- Tool ids pass through unchanged in every direction: `tool_calls[].id` becomes `tool_use.id`, and `tool_result.tool_use_id` becomes `tool_call_id`. `TurnTracker` joins a translated loop by the same ids.
