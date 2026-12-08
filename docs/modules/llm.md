# Module notes: own calls (llm)

Files: `src/llm.ts`. Tests: `test/llm.test.ts`. Plan: Task 2 of `docs/archive/plans/2026-10-20-m2-memory.md`, Task 3 of `docs/archive/plans/2026-10-21-m4-routing-and-compare.md`; spec §9 steps 5 and 8.

## 1. What it does

`llm.ts` makes Commons's own model calls (judge, reflection, compare, embedding) straight to a configured provider, never through the request path.
`complete` sends one non-streamed completion to a catalog model in the provider's own format and returns its text and usage; `embed` posts to an OpenAI-compatible `/embeddings` and returns a `Float32Array`.
Every call, successful or not, is one `requests` row written through `RecordStore.write` with `origin = 'commons'`, a `purpose`, `delta { kind: "side_call" }` and `turn_id` null; `TurnTracker.apply` is never called.

## 2. What it exports and who uses it

- `type OwnCallDeps = { catalog: Catalog; store: RecordStore; conversationId: string; log: (e: TypedError) => void }`. `conversationId` is the client conversation the call serves, or `COMMONS_CONVERSATION`.
- `type Completion = { text: string; usage: Usage; model: string; ms: number; costUsd: number | null; servedProvider: string }`. `costUsd` is OpenRouter's `usage.cost` when the answer carries one, else `null`; `servedProvider` is the answer's `provider` string when present, else the configured provider name. Both are what the row stores.
- `complete(deps, { model, system, user, maxTokens, purpose: judge | route_judge | reflection | compare | route, timeoutMs, signal?, compareGroup? }): Promise<Completion>`. `system: ""` sends no `system` key (Anthropic) and no system message (OpenAI); `compareGroup` goes on the row. Resolves `model` through `Catalog.resolve`; Anthropic body `{ model, max_tokens, system, messages: [user] }` to `<url>/v1/messages`, OpenAI body `{ model, max_tokens, messages: [system, user] }` to `<url>/chat/completions`. Throws an `Error` carrying the `TypedError` fields (`code`, `owner`, `retry`, `status?`, `message?`) on any failure; the row is written first. A `model` outside the catalog throws `Catalog.resolve`'s `CatalogError` before any call (no `TypedError` fields, no row) only when `defaults.anthropic` is unset; otherwise it passes through to that provider and a row is written (see §3). Reachable only from a hand-built config, since `loadConfig` rejects such a name. Used by the judge (Task 5) and later by reflection and compare.
- `send(deps, { model, format, body, purpose: "compare", timeoutMs, compareGroup }): Promise<Completion>`. Replays a client-format body: `catalog.resolve(model, format)`; an OpenAI body to an Anthropic-kind provider throws `commons.format_mismatch` (commons, never, `<model> is served by an anthropic provider; OpenAI bodies are not translated`) before any call and writes no row (D1 = A). An Anthropic body to an OpenAI-kind provider is first `toOpenAIRequest(body)` (M5); the row's `request_json` is that translated body as sent and its endpoint `chat_completions`. Then the body is copied, `model` set to the resolved name, `stream` and `stream_options` removed, and posted to the URL `complete` uses for that kind; text, errors and the row as in `complete`, with `compare_group` set. Used by compare (stage 3).
- `embed(deps, { provider, model, text, timeoutMs }): Promise<Float32Array | null>`. `provider` is a `providers.*` name; posts `{ model, input: text }` to `<url>/embeddings`. `null` on any failure, logged as `commons.embed_failed` (with the cause in `message`, and since memory Stage 1c its code in `cause`, which the events row keeps in `json` for the `embed_failing` sensor, `sensors.md`); `null` with no call and no row when the provider name is not configured. Used by search and save (Tasks 4–5).
- `COMMONS_CONVERSATION = "cv_commons"`: the conversation row for own calls not tied to a client conversation, created by the first write with `client: "commons"`, `conversation_key: "commons"`.
- Error codes a row or a thrown error can carry: `upstream.timeout` (provider, backoff), `upstream.http_<status>` (provider; backoff for 429 and 5xx, else never; `status` set), `upstream.unreachable` (provider, backoff, fetch's message), `upstream.bad_response` (provider, unknown: the body is not a JSON object, or no embedding in it), `commons.aborted` (commons, never: the caller's `signal` fired), plus `record.write_failed` from the store.

Supporting changes in M1 modules: `ClientName` gains `"commons"` (`src/identity.ts`), `RequestRecord.endpoint` gains `"embeddings"` (`src/record.ts`), and `Catalog.provider(name): Provider | undefined` is new (`src/catalog.ts`).

## 3. Decisions not in the plan, and why

- **`Catalog.provider(name)`.** `embed` takes a provider name, not a model, and `Catalog.resolve` would route an uncatalogued embedding model to `defaults.<format>`, the wrong provider. The catalog holds the config privately, so a one-line accessor was the smallest way to the named provider without widening `OwnCallDeps`.
- **`endpoint: "embeddings"`.** The plan says "endpoint as in M1", but M1's union has no value for an embeddings call and the column is free text; a fourth literal is more honest than filing embeddings under `chat_completions`.
- **`Catalog.resolve(model, "anthropic")`.** `resolve` needs a format only for passthrough names; `loadConfig` rejects a `judge_model` or `reflection_model` outside the catalog, so the format never applies. A hand-built config with an uncatalogued name would route to `defaults.anthropic`.
- **A caller's aborted `signal` is `commons.aborted`** (owner commons, retry never), not `client.aborted`: no client is involved. The plan only said the signal is combined with the timeout.
- **`upstream.bad_response`** for a 2xx whose body is not a JSON object (a provider that streams despite no `stream`, an HTML error page; retry `unknown`, raw text kept in `response_json`), and, after review round 1, for a JSON object without the expected content (retry `never`): each call passes a shape check to the internal `call` (Anthropic `content` array, OpenAI `choices` array, embeddings `data[0].embedding` a non-empty numeric array) that runs before the row is written, so the row carries the error and NULL usage instead of looking like a success.
- **`costUsd` is only ever the provider's number** (M4): every own call to a provider whose url contains `openrouter.ai` (embeddings included) gets `usage: { include: true }` merged over any `usage` in the body, forward's rule, and the stored `request_json` is the body as sent. A computed price stays in `cost.ts`. On an error row `costUsd` is `null` and `servedProvider` the configured name, matching `forward.ts`.
- **`complete` and `send` share one internal path** after the body is built (endpoint, URL, shape check, text extraction); `send` takes no `signal`, as the plan's signature has none.
- **Usage on an error is NULL** even if the provider's error body carried numbers, matching `forward.ts`.
- **`send` takes `requested_model` = the `model` it was given**, not the body's `model` (a replayed body may say `commons-auto`); the body's model is replaced before posting.

## 4. How to test

```bash
npm test
```

Passing output ends with every test file passed (counts change; the suite is the reference). The llm tests add a provider `openrouter` at `<mock>/openrouter.ai/api/v1` whose answers carry `usage.cost` and `provider`, and a 500 mode. The llm tests start one `node:http` mock in `beforeAll` that answers `/v1/messages`, `/v1/chat/completions` and `/v1/embeddings` with non-stream JSON, and per test switches to never answering (timeout), answering 429, or answering with `text/event-stream`; a provider named `down` points at `127.0.0.1:1` for the unreachable case. Also run `npm run typecheck` and `npm run check` (both print nothing) and the no-build import check, which must print nothing and exit 0:

```bash
node -e "import('./src/llm.ts')"
```

## 5. Known limits

- **A failed row write never fails the call.** The upstream call has already happened, so `call` logs `record.write_failed` through `deps.log` and goes on: `complete` and `send` return the answer without a `requestId`, and `embed` keeps its null-on-failure contract.
- **A provider that streams anyway.** `complete` never sets `stream`, but a proxy that streams regardless answers `text/event-stream`; the body is not a JSON object, so the call fails with `upstream.bad_response`, the row keeps the raw SSE text in `response_json`, and the judge or reflection that needed the answer gets nothing. There is no SSE assembly here (tested: "a provider that streams anyway").
- **An embeddings endpoint whose dimension changes between calls** (the model was swapped in `commons.yaml`, or the provider upgraded it) is not detected: `embed` returns whatever length comes back, and nothing compares it with the vectors already stored in `memories.embedding`. Cosine similarity over two lengths is meaningless; the search stage must skip rows whose stored length differs from the query vector's and the module that stores vectors should record the dimension or the model with them. Re-embedding the store is the only repair.
- **Anthropic has no embeddings endpoint.** `loadConfig` rejects `memory.embedding.provider` unless its kind is `openai`, and `embed` only ever builds `<url>/embeddings` with a bearer header; pointing it at an Anthropic provider through a hand-built config gets a 404, logged as `commons.embed_failed`, and keyword-only search.
- **OpenRouter's embeddings endpoint and `usage.include`** are only tested against the mock; the M4 live smoke checks that the real endpoint accepts the field. A provider that rejects it fails the embedding (`commons.embed_failed`, keyword-only search).
- **`send` translates one way only (D1 = A)**: an OpenAI body for an Anthropic-kind model is refused; a translated compare row stores the translated body, not the client's (the client's is the replayed row's).
- **`send` does not check the body's shape**: a body that is not a valid request for its format gets the provider's 4xx as `upstream.http_<status>`.
- **No retry, no backoff.** One attempt per call; the caller decides what a `retry: backoff` means (the judge falls back to `same` or `distinct`, search goes keyword-only).
- **`max_tokens` on OpenAI-format requests.** OpenAI's own API deprecates it for `max_completion_tokens` and its reasoning models reject it; compatible endpoints (OpenRouter, Ollama, vLLM) accept it. A reasoning model as judge would fail with `upstream.http_400`.
- **Only text content is read.** Anthropic `text` blocks are joined, OpenAI `choices[0].message.content` must be a string; tool use, refusals or multi-part content give `""`, not an error. A 2xx with an empty `text` is a success.
- **The timeout covers the whole call** (connect, headers and body) through `AbortSignal.timeout`; a slow body read past `timeoutMs` is `upstream.timeout` even though the provider answered.
- **Every own call appends a line to `<trajectories>/<conversationId>.jsonl`** with `request.new: [{ kind: "side_call" }]`, and bumps the conversation's `request_count` and `last_at`; `cv_commons.jsonl` grows with every unbound call. With `store_bodies: delta` or `none` the judge prompt and answer are kept nowhere.
- **A `record.write_failed`** from the store surfaces as the thrown error even when the provider answered; the completion is lost.

## 6. What the next stage needs to know

- Compare (stage 3): call `send` with one `compareGroup` per run and `COMMONS_CONVERSATION` or the recorded conversation in `deps`; check every model's format before the first `send` so a mismatch writes no partial group (`send` refuses before calling, but earlier models of the run would already have rows). Read `costUsd` for OpenRouter rows; price the rest with `priceRequests`.
- Build one `OwnCallDeps` per use with the conversation the call serves (`conversationId` from the request path, or `COMMONS_CONVERSATION` for CLI and background work); `log` gets `commons.embed_failed` only; `complete` reports through its thrown error.
- Bind existing conversations only. An own call bound to a `conversationId` with no row yet creates that row with `client: "commons"` and `conversation_key: "commons"`, and the store's upsert never updates `client` afterwards, so the client's later requests would be filed under the wrong client name.
- Catch `complete` errors as `catch (e) { (e as TypedError).code }`; `upstream.timeout` and `commons.aborted` are the expected judge-deadline outcomes. Pass the judge's 5-second deadline as `timeoutMs` and an `AbortController` as `signal` when one deadline covers several candidates.
- `embed` returns `null` without a call when `memory.embedding` is unset: pass `memory.embedding.provider` and `.model` straight from the config, and treat `null` as "keyword-only", never as an error.
- Store the returned `Float32Array` as `Buffer.from(v.buffer, v.byteOffset, v.byteLength)` and read it back with `new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)`; check the length against the query vector before a dot product (see §5).
- Memory text goes through `store.mask` before it is passed as `text` or inside `user`: `call` masks the stored bodies, not what it sends.
- FTS caveat from Task 1: `memories.id` is `text primary key`, so the table has an implicit rowid; `VACUUM` may renumber rowids and silently desynchronise `memories_fts`. The store or CLI that runs `VACUUM` must follow it with `insert into memories_fts(memories_fts) values('rebuild')`; `insert into memories_fts(memories_fts) values('integrity-check')` throws when they disagree.

## Routing ladder, Task 7 (2026-11-18)

`complete`'s `purpose` gains `"route_judge"`: the calls of `commons judge` (the routing outcome judge, `judge.md`), kept apart from `"judge"` (the memory save judge) so spend grouped by purpose shows them separately.
