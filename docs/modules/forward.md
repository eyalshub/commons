# Module notes: forwarding

Files: `src/forward.ts`, `src/sse.ts`. Tests: `test/forward.test.ts`. Plan: Task 8 of `docs/superpowers/plans/2026-10-20-m1-passthrough-and-record.md`; spec §9 steps 5–6, §8 "Credentials".

## 1. What it does

`forward.ts` sends one validated request to the resolved provider with the provider's key, pipes every response byte to the client sink as it arrives, and parses a copy of the same bytes into a `Captured`: summary, usage, cost, served provider, first-byte latency, the assembled response body and a typed error.
`prepareBody` makes the three allowed edits (model name, `stream_options.include_usage`, OpenRouter `usage.include`) and nothing else.
`sse.ts` splits a byte stream into server-sent events without altering the bytes.

## 2. What it exports and who uses it

From `src/sse.ts`:
- `sseEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<{ event?, data, raw }>`: one item per blank-line-delimited block (`\n\n` or `\r\n\r\n`, whichever comes first) that has a `data:` line; several `data:` lines are joined with `\n`; `raw` is the block's exact bytes. Comment blocks (OpenRouter's `: OPENROUTER PROCESSING` keep-alives) are skipped. Used by `forward`.

From `src/forward.ts`:
- `type UpstreamRequest = { resolved, format, body, headers, signal, endpoint? }` (see §3 for `endpoint`).
- `type Captured = { status, stream, summary, usage, costUsd, servedProvider, firstByteMs, responseBody, error, parseFault }`: the plan's fields plus `parseFault` (branch review), a `TypedError` `{ code: "commons.parse_failed", owner: "commons", retry: "never" }` set once when a frame could not be parsed or assembled; the caller logs it, the row keeps whatever was assembled and is not an error. `stream` means "received as `text/event-stream`": it is `false` when a `stream: true` request was answered with a JSON body or an error status.
- `prepareBody(req): Record<string, unknown>`: a shallow copy of `req.body` with `model = resolved.model`; plus `stream_options.include_usage: true` when the provider kind is `openai` and `body.stream === true`; plus `usage.include: true` when the provider url contains `openrouter.ai`. The input object is not modified.
- `forward(req, sink): Promise<Captured>`: always calls `sink.writeHead` once and `sink.end` once, except when the client aborted before the upstream answered (then only `end`). Never throws. Used by the request path (Task 9), which passes the `node:http` response as the sink and then builds the `RequestRecord` from the `Captured`.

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
- The mock's "stream dies" case destroys the socket 30 ms after the frames so the headers reach `fetch` first; destroying in the same tick makes `fetch` itself fail, which is the `upstream.unreachable` path (and has its own test).

## 4. How to test

```bash
npm test
```

Passing output ends with `Test Files  8 passed (8)` and `Tests  111 passed (111)` (16 in `forward.test.ts`: 3 prepareBody, 1 headers, 3 streams incl. CRLF, 1 OpenRouter, 1 non-stream, 1 count_tokens, 1 json answer to a stream request, 1 stream death, 1 4xx/5xx with `retry-after`, 1 first byte, 1 client abort, 1 unreachable; the branch review added 1 parse fault, 17 now). Also `npm run typecheck`, `npm run check` (both print nothing) and the no-build import check:

```bash
node -e "import('./src/sse.ts').then(()=>import('./src/forward.ts'))"
```

The tests start one `node:http` mock upstream on `127.0.0.1` in `beforeAll`; each test sets a script (status, content type, body or SSE frames, delay, die, hang) and reads back the headers and body the mock received. No network, no real keys.

## 5. Known limits

- **A stream request answered without `text/event-stream`** (a provider that ignores `stream: true`, or a proxy error page with 200) is treated as a non-stream body: bytes pass through unchanged, the body is parsed as JSON if it is JSON, else kept as a string with an empty summary and null usage. No error is raised, so the row looks like a completed call with no usage.
- **Usage frames are read from fixed places only.** Anthropic: `message_start.message.usage` and `message_delta.usage`. OpenAI: any chunk's `usage` object (the last one wins). A provider that reports usage elsewhere (a custom event, a trailing JSON line, response headers) yields null usage and, if it also never sends `[DONE]` or `message_stop`, `upstream.stream_closed`. OpenRouter's `cache_write` is not read because its field name was not verified; `cache_read` is `prompt_tokens_details.cached_tokens`.
- **Not supported:** the OpenAI Responses API (only `/chat/completions`); translation between formats (`format !== provider.kind` is not checked: the body goes to the provider's URL as is and the parser follows the provider's kind, so a mismatch produces a provider error, not a Commons one); Anthropic `thinking`/`redacted_thinking` blocks are kept in `content` but contribute nothing to `summary.text`; OpenAI `n > 1` (only `choices[0]` is assembled); OpenAI `delta.refusal` and `logprobs` are dropped from the assembled message; streamed `error` events inside a 200 SSE stream (Anthropic `event: error`) are not recognised, so they end as `upstream.stream_closed`.
- **SSE parsing** splits on `\n\n` and `\r\n\r\n` (a trailing `\r` is stripped from each line); bare `\r\r` delimiters are not handled. A socket that dies mid-body on the non-SSE path (a 429 body cut short) is reported as `upstream.unreachable` even though a status was already received and sent to the client. `id:` and `retry:` lines are ignored. A trailing block without a blank line is still yielded. The parser re-serialises nothing: the sink has the original bytes.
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
- `request-id` / `x-request-id` are passed to the client; if the server wants them on the row it must read them from the sink's `writeHead` call (they are not on `Captured`).
