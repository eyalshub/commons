# Module notes: server

Files: `src/server.ts`, `src/errors.ts`, `test/helpers/mock-upstream.ts`, `test/helpers/replay.ts`, `fixtures/*`. Tests: `test/server.test.ts`, `test/replay.test.ts`, `test/sse.test.ts` (the stage-5 nit). Plan: Task 9 of `docs/superpowers/plans/2026-10-20-m1-passthrough-and-record.md`; spec §9 (steps 1–3, 5–7), §12, §16.

## 1. What it does

`server.ts` is the gateway on `node:http`: it validates each POST body, identifies the conversation, resolves the model, forwards the request (streamed) to the provider, and records the row and the turn. Nothing else: no translation. Memory injection arrived in M2 (context.md), the `commons-auto` binding in M4 (router.md).
`errors.ts` writes an error body in the client's own provider shape.
The test helpers run fixtures through the real server against a mock provider with a simulated prompt cache; the fixtures are two invented conversations (`fixtures/README.md`).

## 2. What it exports and who uses it

From `src/server.ts`:
- `type ServerDeps = { config, catalog, store, turns, log?, onRequest? }`; `log` defaults to one JSON line per `TypedError` on stderr; `onRequest(status, rec)` (branch review) is called once per forwarded request with the upstream status and the `RequestRecord` about to be written, before the write, so `commons serve` can print a traffic line; it is not called for requests refused before forwarding.
- `createServer(deps): http.Server`: not listening; `commons serve` (Task 10) calls `listen(config.port)`. Routes: `GET /health` → `{"ok":true}`; `POST /v1/messages`, `POST /v1/messages/count_tokens` (Anthropic format), `POST /v1/chat/completions` (OpenAI format); anything else 404.

Request flow (spec §9), per POST: read body (20 MB limit) → `JSON.parse` → zod schema per format (`model: string`, `messages: array`, optional `system`/`tools`/`stream`/`metadata`; unknown fields pass through) on the parsed object, which is then forwarded **as parsed**, not as zod's output (`.passthrough()` reorders keys) → `identify` → route (`commons-auto`: `ensureConversation` then `route` from router.ts, which binds the conversation; a non-`CatalogError` throw there is logged `route.binding_failed` and fails open to `catalog.resolve`; every other name: `catalog.resolve`) → `deltaOf` → `applyContext` (only with `memory.enabled` and `deps.context`: `ensureConversation`, then the memory block into the forwarded copy, header `x-commons-context`; a throw there is logged as `context.failed` and fails open with `status=error`, and `delta.context` is recorded either way; see context.md) → `forward` with `ctx.body` and the `ServerResponse` as sink and an `AbortSignal` tied to the response's `close` → `store.write` (with `switchedFrom` from the route) → `turns.apply`, skipped for `count_tokens`, for any `captured.error`, and for side calls. The inbound `x-api-key` and `authorization` headers are removed before `forward` sees the headers; `forward` never reads them anyway.

Client-facing errors, all without a row: 400 `invalid_json`, 400 `invalid_request` (`<zod path>: <zod message>`, e.g. `messages: Required`), 400 `model_unresolved` (a `CatalogError`, including a `commons-auto` pick with no model of the client's kind, D2), 404 `not_found`, 413 `request_too_large`, 500 `internal_error` (a thrown bug; also logged as `server.internal`). A client that drops the connection mid-upload gets nothing and is logged once as `client.aborted` (owner client, retry never). Upstream errors keep the upstream status and bytes and do get a row (`upstream.http_<status>`, from `forward`).

From `src/errors.ts`:
- `errorBody(format, status, code, message): string`. Anthropic: `{ type: "error", error: { type: <code>, message } }`. OpenAI: `{ error: { message, type: status < 500 ? "invalid_request_error" : "server_error", code } }`. Used by the server and the mock upstream.

From `test/helpers/replay.ts`:
- `type FixtureLine`: the plan's type plus `error?: { code, owner, retry }` (the §12 line has it).
- `rebuildRequests(fixture)`: full bodies; synthetic system of `systemTokens × 4` chars (it names `Primary working directory: /home/dev/sync-tools`, so `project` resolves to `sync-tools`), `toolCount` tools named `Bash, Edit, Read, Write, Glob, Grep, tool_6…` (Anthropic) or `shell, apply_patch, tool_2…` (OpenAI), history accumulated from earlier lines; a failed line adds nothing so its retry rebuilds the same body; a side call is one fixed user line; Anthropic lines carry the session id in `metadata.user_id` as `…__session_<uuid>`.
- `simulateCache(prev, body)`: blocks `[tools, system, ...messages]` as JSON strings, `ceil(chars / 4)` each; leading blocks equal to `prev`'s are `cache_read`, the rest `cache_write`, the last block always `input`.

From `test/helpers/mock-upstream.ts`:
- `startMockUpstream(fixture, opts?)`: answers call *n* from `fixture[n]` (the last line repeats), in the request's format, streamed when `body.stream === true`, usage from `simulateCache` keyed by model (`output` from the fixture line); `/count_tokens` answers the token sum; non-200 lines answer `errorBody` with that status. `opts.hold(body)` is awaited after the first streamed frame (tests use it to hold a stream open). `calls[i]` = `{ url, headers, raw, body, aborted, response }`: `raw` the exact request bytes received, `response` the exact bytes sent.
- `startCommons(fixture, opts?)`: the real server on a random port with the mock as both providers, an in-memory db, a temp trajectories dir, a catalog of three models and the alias `sonnet`, and a `logs` array; `opts.maskSecrets` (default true) sets the store's masking; `opts.aliases` are merged over `sonnet`, `opts.models` appended to the catalog, `opts.db` replaces the fresh in-memory db (a restart, M4); `close()` tears everything down. `PROVIDER_KEYS` are the fake keys the mock must receive.

## 3. Decisions not in the plan, and why

- **`ServerDeps.fetchImpl` is omitted.** `forward` calls the global `fetch`; a field the server could not honour would be a lie. The tests reach the mock through the providers' `url`.
- **`res.on("close")`, not `req.on("close")`.** On Node 24 the request's `close` does not fire for a client disconnect once the body has been consumed (the disconnect test failed with it); the response's `close` fires, and `res.writableFinished` tells a finished response from a dropped one.
- **`turns.apply` is skipped on every `captured.error`** (the brief's rule). The record module's notes expected an error row to be tagged with the open turn's id; here an error row has `turn_id = null` even mid-turn, and the tool results it carried are joined by the retry that follows (the join only needs `result_request_id is null`). The replay fixtures exercise exactly that.
- **Every `captured.error` is logged** through `log`, not only record failures (spec: every error on the record path is logged with the typed shape). So is `captured.parseFault` (`commons.parse_failed`, branch review), which is not an error on the row: the response was delivered whole and the row keeps what was assembled.
- **`requests.stream` is "received as SSE"** (`captured.stream`), so a stream request answered by a 429 JSON body is stored with `stream = 0`.
- **404 uses the Anthropic envelope**: there is no client format for a route that does not exist.
- **A `CatalogError` is a 400 to the client** (`model_unresolved`, the catalog's message) with no row: it means `defaults.<format>` is unset or an alias is broken, which the client cannot fix, but a 5xx would make Claude Code retry.
- **Fixture shape.** The brief fixes 9 lines, turn A at seq 2–6, turn B at 7–9 and 3 tool calls. With two `end_turn` responses that leaves three requests that neither call a tool nor end a turn; they are 529 "overloaded" answers that Claude Code retries (seq 4, 5 and 8), which also exercises Review Focus 2 and the cache on an identical retry body. Same device in the OpenAI fixture (one 429 at seq 3). `fixtures/README.md` says so.
- **Review round 1.** The forwarded body is the parsed JSON object, not zod's `.passthrough()` output, which put schema keys first (the passthrough test now compares the upstream's raw bytes with the client's string, model name swapped, and the OpenAI stream case with `stream_options` appended). A connection dropped mid-upload is a `client.aborted` log line and nothing else (it was a `server.internal` 500 attempt). The credential test runs with masking off and a value no masking rule matches, and also asserts the strings `x-api-key` and `authorization` are absent, so a header leak would show as itself.
- **Extra helper exports** beyond the plan's list: `startCommons`, `PROVIDER_KEYS`, `MockOptions`; `FixtureLine.error`. Test isolation: `server.test.ts` starts a fresh server, mock and db per test (`beforeEach`), so "no row written" is checked against an empty table.
- **SSE single scan** (carried nit): `sse.ts` now walks each new byte range once for `\n` and tests its neighbours for `\n\n` / `\r\n\r\n`, keeping the scan position across chunks; a 2 MB CRLF chunk of 36-byte events parses in well under 500 ms (the old code took ~25 ms for 2 000 events and grew quadratically).

## 4. How to test

```bash
npm test
```

Passing output ends with `Test Files  11 passed (11)` and `Tests  127 passed (127)` (2 scaffold, 16 config, 7 catalog, 43 redact, 7 identity, 7 record, 13 turns, 16 forward, 2 sse, 11 server, 3 replay). Also `npm run typecheck` and `npm run check` (both print nothing) and the no-build import check:

```bash
node -e "import('./src/errors.ts').then(()=>import('./src/server.ts'))"
```

The server tests take about 1.5 s: the disconnect test waits for the row with `vi.waitFor`, and every test starts its own server pair. No network, no real keys.

## 5. Known limits

- **Body limit.** The 413 `request_too_large` is sent as soon as the chunk that crosses 20 MB arrives; the rest of the upload is drained and dropped (the connection is not cut), and no row is written. There is no limit on the number of concurrent requests and no request timeout; a provider that never answers holds the request until the client disconnects.
- **Two requests of one conversation at once.** Nothing serialises them: both are forwarded immediately, and `seq` is assigned when each one *finishes* (`store.write` is synchronous, so the two writes never interleave, but the order is completion order). A slow stream started first can get the higher `seq`; `TurnTracker` then sees the later request first, so a user message that arrives while a tool loop is still streaming would be applied before the tool call it interrupts. Claude Code sends one main request at a time per session, so in practice only the title side call races the first turn request (see the fixture, where the title call is seq 1 only because it finished first).
- **Not served:** the OpenAI Responses API (`/v1/responses` is a 404), translation between formats (an OpenAI-format body is forwarded to the OpenAI-kind default provider as is; `format` is never compared with `provider.kind`, except by a `pick` alias, D2). `commons-auto` binding and `switched_from` arrived in M4; its limits (a 5-second lock wait that then fails open, fail-open serving a model other than the bound one) are in router.md §5. Memory injection and Commons's own calls arrived in M2 (context.md, llm.md). `GET` on the API routes is a 404, there is no CORS handling, and query strings are ignored.
- **Error rows carry no turn id** (see §3), so `commons cost` grouping by turn must treat `turn_id is null` rows inside a turn's seq range as part of it, or report them separately.
- **The record is written after the whole response has been sent**, so a request whose client disconnected is still recorded (`client.aborted`) but one whose *process* dies mid-stream is not recorded at all.
- **Record failures reach only the log.** A `record.write_failed` (locked database, full disk) leaves the client with a complete response and no row, no JSONL line; the log line is the only trace.
- **Zod keeps the first issue only** in the 400 message. Unknown top-level fields and anything inside `messages` pass through unvalidated (spec: validate the envelope, forward the body).
- **Test harness limits.** The mock's cache is a per-model `Map` that never expires and ignores `cache_control` placement; usage is `ceil(chars / 4)` per JSON block, nothing like a tokenizer; the mock answers fixture lines by arrival order, so a test that sends out of order gets the wrong line; `rebuildRequests` handles one conversation per fixture file; `at`, `firstByteMs` and `durationMs` from the fixture are never used.
- **Byte identity of the forwarded body holds for the parsed object's key order only.** `JSON.parse`/`JSON.stringify` move integer-like object keys (`"1"`, `"42"`) to the front of their object and re-serialise `\uXXXX` escapes, so a client body with such keys or escapes reaches the provider with the same values but not the same bytes.
- **Live smoke (Task 10) done; finding in the README under "Verified with".** Claude Code 2.1.302 sends both `x-claude-code-session-id` and `metadata.user_id`, but the latter is now a JSON string with a `session_id` field, not the `session_<uuid>` form `identify` falls back to; the header carried the identity. The user agent is `claude-cli/2.1.302 (external, claude-desktop, agent-sdk/0.3.299)`, the path is `/v1/messages?beta=true` (the query string is ignored, as above), and no `count_tokens` call was observed in a one-prompt run.

## 6. What the next stage needs to know

- `commons serve` wiring, in order: `loadConfig` (it already exits on a missing key, Review Focus 4) → `openDb(join(data_dir, "commons.db"))` → `new RecordStore(db, { trajectoriesDir: join(data_dir, "trajectories"), storeBodies: config.trajectory.store_bodies, maskSecrets: config.trajectory.mask_secrets, ownSecrets: <every non-empty providers.*.key> })` → `new TurnTracker(store)` → `createServer({ config, catalog: new Catalog(config), store, turns }).listen(config.port)`. `data_dir` is only absolute when it started with `~`; resolve a relative one against `cwd` first.
- `cost_usd` on a row is the provider-reported cost only (OpenRouter). `commons cost` prices `usage_input`, `usage_output`, `cache_read`, `cache_write` with `catalog.price(served_model)` and prints "unknown" when that is `undefined`; NULL usage must stay unknown, never 0.
- For the cost test, `startCommons` + `rebuildRequests` give a populated in-memory db from a fixture in about 300 ms; `c.db` and `c.store` are exposed.
- The default `log` writes JSON to stderr; `serve` can pass its own to add a timestamp or a level. Typed errors never contain headers or bodies.
- `createServer` does not bind the port; print the listening line after `listen` succeeds, and handle `EADDRINUSE` there.
- The live smoke (above) decides the README's session-signal note; until then, treat `metadata.user_id` as the signal Claude Code sends.
