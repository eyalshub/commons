# Module notes: forwarding

Files: `src/forward.ts`, `src/sse.ts`. Tests: `test/forward.test.ts`. Plan: Task 8 of `docs/archive/plans/2026-10-20-m1-passthrough-and-record.md`, Tasks 4–5 of `docs/archive/plans/2026-10-21-m5-translation.md`; spec §9 steps 5–6, §8 "Credentials".

## 1. What it does

`forward.ts` sends one validated request to the resolved provider with the provider's key, pipes every response byte to the client sink as it arrives, and parses a copy of the same bytes into a `Captured`: summary, usage, cost, served provider, first-byte latency, the assembled response body and a typed error.
`prepareBody` makes the allowed edits (model name, `stream_options.include_usage`, OpenRouter `usage.include`, and for `gpt-6*` on an `openai` provider: `max_tokens` renamed to `max_completion_tokens`, `reasoning_effort: "none"` when tools are sent and the client set none) and nothing else.
When an Anthropic client is served by an OpenAI-kind provider (M5, D1 = A), the body is first translated with `toOpenAIRequest` (translate.md), and the client gets translated bytes instead of the raw ones; `Captured` is still filled from the provider's own frames.
`sse.ts` splits a byte stream into server-sent events without altering the bytes.

## 2. What it exports and who uses it

From `src/sse.ts`:
- `sseEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<{ event?, data, raw }>`: one item per blank-line-delimited block (`\n\n` or `\r\n\r\n`, whichever comes first) that has a `data:` line; several `data:` lines are joined with `\n`; `raw` is the block's exact bytes. Comment blocks (OpenRouter's `: OPENROUTER PROCESSING` keep-alives) are skipped. Used by `forward`.

From `src/forward.ts`:
- `type UpstreamRequest = { resolved, format, body, headers, signal, endpoint?, fallback?, onAttempt? }` (see §3 for `endpoint`; `fallback?: Resolved` and `onAttempt?: (a: Attempt) => void` M7, below).
- `type Captured = { status, stream, summary, usage, costUsd, servedModel, servedProvider, attempts, retryAfter, firstByteMs, responseBody, error, parseFault }`: the plan's fields plus `parseFault` (branch review), a `TypedError` `{ code: "commons.parse_failed", owner: "commons", retry: "never" }` set once when a frame could not be parsed or assembled; the caller logs it, the row keeps whatever was assembled and is not an error. `stream` means "received as `text/event-stream`": it is `false` when a `stream: true` request was answered with a JSON body or an error status.
- `prepareBody(req): Record<string, unknown>`: a shallow copy of `req.body` (of `toOpenAIRequest(req.body)` when translating, see below) with `model = resolved.model`; plus `stream_options.include_usage: true` when the provider kind is `openai` and `body.stream === true`; plus `usage.include: true` when the provider url contains `openrouter.ai`; when the provider kind is `openai` and `resolved.model` starts with `gpt-6`, `max_tokens` becomes `max_completion_tokens` (unless that is already set) and, when `tools` is a non-empty array and `reasoning_effort` is unset, `reasoning_effort: "none"` (OpenAI rejects both on that family; 2026-11-19, from recorded 400s). Verified live: gpt-6-luna and gpt-6-sol then take tools; gpt-6.1-sol and gpt-6-astra reject `none` too, so they cannot take tools on chat completions at all (needs `/v1/responses`, not built). The input object is not modified.
- `forward(req, sink): Promise<Captured>`: always calls `sink.writeHead` once and `sink.end` once, except when the client aborted before the upstream answered (then only `end`). Never throws. Used by the request path (Task 9), which passes the `node:http` response as the sink and then builds the `RequestRecord` from the `Captured`.

**Translation** (M5 Task 4). `translating = req.format === "anthropic" && req.resolved.provider.kind === "openai"`; every other pair is passthrough, unchanged byte for byte. When translating:
- the upstream URL, headers and parser follow the provider's kind (OpenAI), as for any OpenAI call;
- the tap still sets `firstByteMs` but writes nothing to the sink;
- SSE: each parsed event goes to one `anthropicStream(req.body.model)` and then to the assembler; the translator's frames are written to the sink before the next upstream event is read. A stream that dies before `[DONE]` gives the client no `message_stop`;
- non-SSE: the whole body is read before the head is written, then the sink gets `JSON.stringify(toAnthropicMessage(body, req.body.model))` for a 2xx JSON object, `toAnthropicError(status, text)` for a non-2xx, and the raw text for a 2xx that is not a JSON object (an array, `null`, a number, a string, or not JSON);
- status, `retry-after`, `request-id` and `x-request-id` are passed as for passthrough; `content-type` is `application/json` whenever the client gets JSON the translator built, else the upstream's. `Captured` (usage, cost, served provider, `responseBody`, summary, error) is the provider's, assembled by its kind, so the row keeps the OpenAI answer.

**One fallback attempt** (M7 Task 4, fallback.md). With `req.fallback` set, a first attempt that fails before its first byte (`reasonOf(status, unreachable)` ≠ null: 429, 5xx, or the fetch threw; the client not aborted) has its body cancelled, is handed to `req.onAttempt` at once (the server cools the model there, before the fallback runs) and listed in `Captured.attempts` (`{ model, provider, reason, status, retryAfter, ms }`), and the same path runs once more with `req.fallback` as `resolved`, with no fallback of its own; `prepareBody` runs again for it, so translation and `model` follow the candidate. `Captured.servedModel`, `servedProvider`, `translated`, `droppedFields` describe the attempt that answered. The client is headed only after that decision, which is the one change to the response path: a 4xx, a mid-stream close, a cut non-stream body and every request without `fallback` are exactly as before, with `attempts: []` and `servedModel = resolved.model`.

**OpenRouter on the Anthropic format** (M5 Task 5). The Anthropic assembler reads `provider` from `message_start.message.provider` and `cost` from `message_delta.usage.cost`, the two places the D5 capture showed (OpenRouter's `cost_details` and `is_byok` ride along in `responseBody.usage`, unread).

Upstream URL: anthropic `${url ?? "https://api.anthropic.com"}/v1/messages` (`/count_tokens` appended for that endpoint); openai `${url ?? "https://api.openai.com/v1"}/chat/completions`.
Outbound headers: `content-type` (default `application/json`), `accept` (default `*/*`), and for anthropic `anthropic-version` (default `2023-06-01`) and `anthropic-beta` when present; the key goes in `x-api-key` (anthropic) or `authorization: Bearer` (openai). Inbound `x-api-key` and `authorization` are not read at all, so they are never forwarded, stored or logged. The client sees upstream `content-type`, `retry-after`, `request-id` and `x-request-id` only.

Error table (`error` on `Captured`; usage and cost are reset to null in every error case):

| case | code | owner | retry | client gets |
|---|---|---|---|---|
| upstream status not 2xx | `upstream.http_<status>` (`status` set) | provider | 429 or 5xx → backoff, else never | status and body unchanged |
| stream ended or socket died before its terminal frame | `upstream.stream_closed` | provider | unknown | the bytes that arrived |
| client signal aborted (before or during) | `client.aborted` | client | never | whatever arrived; upstream fetch is aborted |
| fetch itself failed (DNS, refused), or the socket died mid-body on the non-SSE path | `upstream.unreachable` (`message` set) | provider | backoff | 502 with `{ type: "error", error: { type, message } }`; or the status and bytes already sent |

Terminal frame: Anthropic `message_stop`; OpenAI `data: [DONE]`. `stopReason` is `aborted` for `client.aborted` and `upstream.stream_closed`; for a 4xx/5xx it stays `null` (nothing was aborted; the request never ran).

## 3. Decisions that were not in the plan, and why

- **`UpstreamRequest.endpoint?: "messages" | "count_tokens"`** was added. The plan's URL rule names `/v1/messages/count_tokens` but its `UpstreamRequest` had no field to pick it; default is `messages`. A `count_tokens` response (`{ input_tokens }`) is kept in `responseBody` with usage all null and an empty summary, so the count is never booked as spend.
- **Bytes are tapped once with a `TransformStream`**, not `tee()`: the sink gets each chunk before the parser sees it, in order, and `firstByteMs` is set in that tap, so it is the first body byte (for a 4xx too), not the headers.
- **Stream assembly produces the non-stream shape** the record module expects: Anthropic `{ id, type, role, model, content[], stop_reason, stop_sequence, usage }` from `message_start` + deltas (`message_delta.usage` is merged into `usage`); OpenAI `{ id, object: "chat.completion", model, choices: [{ index: 0, message: { role, content, tool_calls }, finish_reason }], usage }`. `ResponseSummary` is then computed from that body by the same function as for a non-stream body.
- **Tool arguments that are not valid JSON** (a stream cut mid-argument) are kept as the raw string in `summary.toolCalls[].arguments` instead of throwing.
- **A `usage` object missing a field leaves that field as it was** (null unless an earlier frame set it); OpenAI `prompt_tokens_details.cached_tokens` fills `cache_read`; nothing fills OpenAI `cache_write`.
- **`upstream.unreachable`** is not in the plan's list but a refused connection must answer the client somehow; the 502 body uses the Anthropic error envelope regardless of inbound format (one shape, documented).
- **Error cases reset usage and cost to null** even when `message_start` already reported input tokens, following the spec's "stream that died before its usage frame → NULL usage". The partial text and tool calls assembled so far stay in `summary` and `responseBody` for the trajectory.
- **M5: the translator runs before the assembler, each in its own per-event guard** (review round 1). A translator throw (for example `delta.tool_calls` that is not an array) marks `parseFault` like a bad frame, and the assembler still gets the event, so the row keeps its usage. A 2xx body is translated only when it parses to a JSON object that is not an array.
- **M5: a translated non-SSE answer is headed after its body is read** (review round 1), so the `content-type` matches what the client gets. If that body is cut mid-way, the head was never written, so the client gets the `upstream.unreachable` 502 envelope; `Captured.status` keeps the upstream status.
- **M5 Task 5 reads exactly the captured fields**, not both places the plan listed (`message_start.message.usage.cost` and a top-level `provider` are not read): the brief fixed the D5 capture's shape, where `message_start.message.usage` has no `cost` and no other frame has `provider`.
- **Task 3's last check (translate.md) runs here too**: the translated stream test feeds the client's frames back through `forward` on an Anthropic-kind upstream and compares the private assembler's body with `toAnthropicMessage` of the provider's answer. The assembler stays private.
- **M7: the body of the function became `attempt(req, sink, t0, mayFallBack)`**, which returns the `Captured` or, on a fallback-class failure with `mayFallBack`, the `Attempt`; `forward` runs it once or twice. `t0` is shared, so `firstByteMs` of a fallback counts from the request's start. The failed body is cancelled with `res.body?.cancel()` and not awaited (its rejection ignored): a body that never ends cannot hold the fallback, and that connection is not reused.
- The mock's "stream dies" case destroys the socket 30 ms after the frames so the headers reach `fetch` first; destroying in the same tick makes `fetch` itself fail, which is the `upstream.unreachable` path (and has its own test).

## 4. How to test

```bash
npm test
```

Passing output ends with `Test Files  8 passed (8)` and `Tests  111 passed (111)` (16 in `forward.test.ts`: 3 prepareBody, 1 headers, 3 streams incl. CRLF, 1 OpenRouter, 1 non-stream, 1 count_tokens, 1 json answer to a stream request, 1 stream death, 1 4xx/5xx with `retry-after`, 1 first byte, 1 client abort, 1 unreachable; the branch review added 1 parse fault; M5 added 6 translation tests (non-stream, stream, stream death, 429, OpenRouter stream, passthrough guard) and 2 OpenRouter Anthropic-stream tests; review round 1 added 4 (translator throw, 2xx array, content-type, cut body): 29 now, and the full `npm test` prints `Tests  410 passed (410)`). Also `npm run typecheck`, `npm run check` (both print nothing) and the no-build import check:

```bash
node -e "import('./src/sse.ts').then(()=>import('./src/forward.ts'))"
```

M7 Task 4 added 6 tests (429 then 200, refused then 200, 503 then 503, a 400 with a fallback set, a stream closed after its first byte, no fallback set): 35 in `forward.test.ts`, and `npm test` prints `Tests  671 passed (671)` after the Stage 3 review (the 6 here plus 6 `fallback`, 10 `server`, 1 `dashboard-api`, 1 `ui-lib`, plus the M6.5 closing-fix server test, on top of 646). The mock now takes a script per requested model (`byModel`) and records the model of every call.

The tests start one `node:http` mock upstream on `127.0.0.1` in `beforeAll`; each test sets a script (status, content type, body or SSE frames, delay, die, hang) and reads back the headers and body the mock received. No network, no real keys.

## 5. Known limits

- **A stream request answered without `text/event-stream`** (a provider that ignores `stream: true`, or a proxy error page with 200) is treated as a non-stream body: on passthrough the bytes pass through unchanged (on the translated path the body is translated as any non-stream answer), the body is parsed as JSON if it is JSON, else kept as a string with an empty summary and null usage. No error is raised, so the row looks like a completed call with no usage.
- **Usage frames are read from fixed places only.** Anthropic: `message_start.message.usage` and `message_delta.usage`. OpenAI: any chunk's `usage` object (the last one wins). A provider that reports usage elsewhere (a custom event, a trailing JSON line, response headers) yields null usage and, if it also never sends `[DONE]` or `message_stop`, `upstream.stream_closed`. OpenRouter's `cache_write` is not read because its field name was not verified; `cache_read` is `prompt_tokens_details.cached_tokens`.
- **Not supported:** the OpenAI Responses API (only `/chat/completions`); translation from an OpenAI client to an Anthropic-kind provider (D1 = A; the server refuses it before `forward`, which would otherwise send the body as is); Anthropic `thinking`/`redacted_thinking` blocks are kept in `content` but contribute nothing to `summary.text`; OpenAI `n > 1` (only `choices[0]` is assembled); OpenAI `delta.refusal` and `logprobs` are dropped from the assembled message; streamed `error` events inside a 200 SSE stream (Anthropic `event: error`) are not recognised, so they end as `upstream.stream_closed`.
- **SSE parsing** splits on `\n\n` and `\r\n\r\n` (a trailing `\r` is stripped from each line); bare `\r\r` delimiters are not handled. A socket that dies mid-body on the non-SSE path (a 429 body cut short) is reported as `upstream.unreachable` even though a status was already received and sent to the client. `id:` and `retry:` lines are ignored. A trailing block without a blank line is still yielded. The parser re-serialises nothing: the sink has the original bytes.
- **Translated path limits.** The client's first byte comes later than `firstByteMs`: on a stream, after the first upstream event is parsed and translated; on a non-stream answer, after the whole body was read. A 2xx answer that is not a JSON object passes raw, in a format the Anthropic client cannot read. A raw 2xx keeps the upstream's `content-type`; JSON the translator built is always `application/json`. An OpenAI client on an Anthropic-kind provider is refused by the server, not here. Every limit of the translator itself (dropped fields, generated tool ids, tool calls lost when a stream dies before [DONE]) is in translate.md §5.
- **OpenRouter Anthropic streams:** only `message_start.message.provider` and `message_delta.usage.cost` are read; if OpenRouter moves either, the row silently goes back to the configured provider name or a null cost.
- **M7 fallback:** one second attempt at most, never after the first byte, never on a 4xx other than 429; the second attempt's failure is the request's error with `attempts` still one entry, and it is handed to `onAttempt` too (`Captured.retryAfter` carries its `Retry-After`), so the server cools the fallback model. Details and the cooldown in fallback.md §5.
- **No timeout.** A provider that accepts the connection and never answers holds the request until the client aborts (`client.aborted`); the spec's "no retry in version 1" is honoured, but there is also no upstream deadline.
- **Response headers:** only `content-type`, `retry-after`, `request-id` and `x-request-id` reach the client; rate-limit headers (`anthropic-ratelimit-*`, `x-ratelimit-*`) do not, so a client that paces itself on them cannot. Upstream `content-encoding` and `content-length` are intentionally dropped because `fetch` has already decompressed the body.
- **Body re-serialisation:** the forwarded body is `JSON.stringify(prepareBody(req))`, so key order and whitespace of the client's JSON are not preserved (values are). `prepareBody` on an `openai` provider with `url` containing `openrouter.ai` but no `stream` adds only `usage.include`.
- **A frame the assembler cannot take** (non-JSON `data:`, a `content_block_delta` for an index with no start) sets `parseFault` once and the loop keeps draining, so the client gets every byte and usage from later frames is still captured (tested); the frames lost to the fault are missing from `summary` and `responseBody` with no marker on the row beyond the log line. A bug outside the per-event feed still surfaces as `upstream.unreachable` with the exception message, after the client already got the headers and bytes; that path is not tested.

## 6. What the next stage needs to know

- Call `forward(req, res)` with the `node:http` `ServerResponse` as the sink (`writeHead`, `write`, `end` match). Pass the validated body (`stream` must be a boolean on it), the inbound headers lower-cased as Node gives them, and an `AbortSignal` tied to the client socket (`req.on("close")` → `controller.abort()`), which is what makes Review Focus 1 work.
- Build the `RequestRecord` from `Captured` directly: `usage`, `costUsd`, `firstByteMs`, `error`, `responseBody` map one to one; `stopReason = summary.stopReason`; `servedProvider = captured.servedProvider`; `durationMs` is yours to measure around the `await`. Pass `response: null` to `TurnTracker.apply` whenever `captured.error` is set, else `captured.summary` (as the record module's §6 says); `responseBody` is already the assembled non-stream shape the JSONL `content` heuristic wants.
- Review Focus 2 (`upstream.http_<status>`) and Focus 1 (`client.aborted`) are produced here; the server only has to record them. A `Captured` with `status: 0` means the client aborted before upstream answered: nothing was written to the sink but `end()`.
- `Resolved.provider.key` is used inside `upstreamHeaders` only; do not log `req` or the headers object it builds. The `message` on `upstream.unreachable` is Node's fetch error text (host and port, never the key).
- Set `endpoint: "count_tokens"` for `/v1/messages/count_tokens`; the record's `endpoint` for OpenAI is `chat_completions` and is not part of `UpstreamRequest`.
- M5 stage 3: a translated row has OpenAI usage (`prompt_tokens` includes `cached_tokens`, so `usage_input` includes `cache_read`, and `cache_write` is NULL); pricing must read the usage's format from the served model's provider kind (Task 8). `llm.send` and `compare` do not go through `forward` and need `toOpenAIRequest` on their own (Task 7).
- M7: `servedModel` on the row is `captured.servedModel`, not `resolved.model`; `captured.attempts` is what the server turns into `fallback.<reason>` events and cooldowns (fallback.md).
- `request-id` / `x-request-id` are passed to the client; if the server wants them on the row it must read them from the sink's `writeHead` call (they are not on `Captured`).
