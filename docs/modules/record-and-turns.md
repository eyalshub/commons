# Module notes: record and turns

Files: `src/db.ts`, `src/record.ts`, `src/turns.ts`. Tests: `test/record.test.ts`, `test/turns.test.ts`. Plan: Tasks 6–7 of `docs/archive/plans/2026-10-20-m1-passthrough-and-record.md`; spec §9 steps 6–8 and §12.

## 1. What it does

`db.ts` opens the SQLite file (or `:memory:`) and creates the four M1 tables (`conversations`, `requests`, `turns`, `tool_calls`) with the plan's exact column names.
`record.ts` writes one request row per call in one transaction: upserts the conversation, assigns `seq`, masks the bodies, and, after the commit, appends the §12 JSONL line to `<trajectoriesDir>/<conversation_id>.jsonl` (a failed append never undoes the row: it prints a `record.jsonl_failed` line on stderr).
`turns.ts` turns a request body into a `Delta` (what is new since the previous request), and `TurnTracker` opens, continues, closes or abandons the conversation's turn from that delta and the response, joining each `tool_use` id to the `tool_result` that answers it.

## 2. What it exports and who uses it

From `src/db.ts`:
- `openDb(path: string): DatabaseSync`: creates the schema with `create table if not exists`, so opening an existing file is a no-op. Used by `serve` and the CLI (Tasks 9–10). M6 Task 1: also `journal_mode = wal` on a file and the migrations up to `SCHEMA_VERSION` (1: the §9.1 tables, the legacy run, `request_meta` / `conversation_meta` for old rows), each once; see evidence.md.
- Memory Stage 1 Task 2 (2026-11-26): `SCHEMA_VERSION` 7. `MIGRATION_7` adds `turns.turn_key text` and `turns.user_index integer`, both nullable: rows before 7 keep null and never match a new pair.
- Routing ladder Task 3 (2026-11-18): `SCHEMA_VERSION` 6. `MIGRATION_6` adds to `route_decisions` the nullable `family`, `score` (raw 1–5), `rung`, `pool` (JSON array of candidate names), `pick` (check `random | only | stepped_up`), `classifier_model`, `classifier_prompt` (8-hex prompt version), so M11 rows stay valid with NULLs; adds `reflection_runs.outcome_missing` (nullable integer); and creates `route_outcomes` (one row per grading: `conversation_id`, `decision_id`, `at`, `source` check `reflection | judge | person`, `model_graded`, `task` check `done | partial | failed | unclear`, `label_ok` check 0/1/NULL, `note`, `grader_model`, `reflection_run_id`, `cost_usd`) with index `route_outcomes_conv(conversation_id, at)`. Nothing writes the new columns or table yet (Tasks 5–7 of the ladder plan).

From `src/record.ts`:
- Types `Usage`, `TypedError`, `RequestRecord`, `ConversationRow`, `RequestRow` exactly as the plan lists them. M4 Task 1: `RequestRecord` gains `switchedFrom?: string | null` and `compareGroup?: string | null` (absent = NULL), `RequestRow` gains `switched_from` and `compare_group`; `write` stores both (set by the router and by compare).
- M6 Task 3: `type RequestMeta` and `RequestRecord.meta?`; `write` inserts `request_meta` (run, ok, provider kind, sources, translation, timings, `redactions`) and `conversation_meta` (insert or ignore, `project_source = identity.projectSource ?? "none"`) in the request row's transaction, before the JSONL line; a failure there rolls the row back as `record.write_failed`. Columns and who fills each: evidence.md §2.
- M10.6 §3.1: `RequestMeta.shape?: RequestShape | null` (from `src/shape.ts`); `write` stores it as `request_meta.tools_offered`, `tools_bytes`, `system_bytes` and `tools_names` (sorted, comma-joined), the last only when it differs from the conversation's latest non-NULL `tools_names` before this `seq` (NULL = unchanged). Absent or null shape, or any error computing the columns: all four NULL, the row is still written. `server.ts` passes `requestShape(body)` of the client body (before the context block is injected).
- `class RecordStore(db, { trajectoriesDir, storeBodies, maskSecrets, ownSecrets, runId? })` (`runId` default `LEGACY_RUN`, M6) with `write(rec): { requestId, seq, conversationId }`, `conversation(id)`, `requests(conversationId)` (ordered by `seq`), `updateTurn(requestId, turnId)`, `mask(text): string` (the masking `write` applies to bodies, for text stored by other modules). It also exposes `readonly db` (see §3). Used by the request path (Task 9), `TurnTracker`, and `commons cost` (Task 10).

From `src/turns.ts`:
- `type Delta`, `type ResponseSummary` as in the plan.
- `deltaOf(body, format): Delta`: `side_call` when `tools` is missing or empty; otherwise looks at the newest message after skipping trailing `role: system` messages. Anthropic: a user message with person text → `user_text`; with only `tool_result` blocks → `tool_results` (`approxTokens = ceil(chars / 4)`); anything else → `continue`. OpenAI: the trailing run of `role: tool` messages → `tool_results` keyed by `tool_call_id`; `role: user` → `user_text`.
- M6 stage 2: `deltaOf(body, format, chat?: { model, sideModels })`: with `chat`, `side_call` only for a side model or a newest user message matching a UI's task prompt (`UI_TASK_PATTERNS`); otherwise the classification above, with or without tools (profiles.md).
- M10.6: `textOf(content)` is exported (text blocks of a string or block array, joined with `
`; `shape.ts` reads system text with it).
- M10.6 §3.2: `tool_results` items gain `chars` (length of the unmasked text) and `error` (Anthropic `is_error === true` → 1, else 0; OpenAI `role: tool` → `textError(text)`, Task 7b). `null` remains only on rows recorded before M10.6. `apply` writes `tool_calls.result_chars` = length of the **masked** text (mask, then measure, then cut `result_text` to 300) and `result_error` = `error`.
- `personText(content): string`: the text blocks of a string or block array, joined with `\n`, with every `<system-reminder…>…</system-reminder>` block removed (any attributes, any case), trimmed; `""` when nothing is left.
- Memory Stage 1 Task 1: `type LatestUser = { index, text, key }`; `latestUserMessage(messages: unknown[], format: Format): LatestUser | null` walks back from the end and returns the first `role: user` message whose `personText` is non-empty (so trailing system, tool and assistant messages, and Anthropic `tool_result`-only user messages, are passed over); `key = turnKey(text)`. `format` is taken for the signature: both formats are read the same way today. `turnKey(personText): string` (sha256 hex) moved here from `context.ts`, which re-exports it; `turns.ts` imports nothing from `context.ts`. Used by `deltaOf`, `context.ts` and `src/dashboard/rebuild.ts`.
- Memory Stage 1 Task 2: every `Delta` except `side_call` carries `user?: LatestUser | null`, the finder's answer on the request's messages (`deltaOf` always sets it; null when no message has person text). The kinds keep their meaning for what is new at the end of the request.
- Memory Stage 1 Task 2: `TurnTracker.apply` (same signature): with a response and a `user`, the request is compared with the conversation's most recent turn (the open one when there is one) by `(turn_key, user_index)`. Same pair: the request takes that turn's id; an open turn continues, a closed one is joined and not reopened (a regenerate or a client retry; its stop reason may move `ended_seq` to the new answer). A new pair: the open turn, if any, becomes `abandoned` and a new turn opens with `prompt_text = mask(user.text)`, `turn_key`, `user_index`. So a turn opens on any request whose person message is new, whatever the client appends after it (Open WebUI's Skills pair, a tool loop).
- `class TurnTracker(store)` with `apply(conversationId, requestId, seq, delta, response): { turnId }`. Used by the request path (Task 9) right after `store.write`.

## 3. Decisions that were not in the plan, and why

- **`RecordStore.db` is a public readonly field.** The plan says `TurnTracker` "writes via the store's db in one transaction" but gave the store no way to hand the connection out; a field is the smallest one.
- **The write failure is an `Error` carrying the `TypedError` fields** (`code: record.write_failed`, `owner: commons`, `retry: unknown`, `message`), via `Object.assign`, so callers get a stack trace and `catch (e) { e.code }` both work without a new exported class.
- **JSONL `request.new` is the masked delta wrapped in an array** (`[{ kind, text }]` or `[{ kind, results }]`), since §12 draws it as a list and the store does not know the `Delta` type (Task 7 depends on Task 6, not the reverse). `systemTokens` is omitted.
- **JSONL `response.status`** is `error.status` when the error has one, else `200` when a response body exists, else `null`. `response.content` is the masked body's `content` array (Anthropic), else the first OpenAI choice's `message` in a one-element array, else `[]`.
- **`client.version` and `client.sessionId` are `null`, not absent**, in the JSONL line when unknown, so every line has the same keys.
- **Turn-close rule:** a response whose `stopReason` is `tool_use` or `tool_calls` (OpenAI's name) keeps the turn open; `null` also keeps it open (no stop reason means the response never finished, so the client will retry); every other string closes it as `completed` with `ended_seq = seq`.
- **A `null` response changes no turn state** (see §5), so a failed first request opens no turn, as Review Focus 2 requires.
- **`turn_count` counts opened turns**, incremented when a turn opens (so it equals the new turn's `idx`), abandoned ones included. An abandoned turn keeps `ended_seq = null`.
- **`project` is the first non-null value seen**: the upsert sets `project = coalesce(project, excluded.project)` (branch review), because a Claude Code session's first request is the title side call, whose system prompt may lack the working directory; a later, different value never replaces it. The upsert otherwise updates only `last_at` and `request_count`.
- **`error_json` is masked like the bodies** (branch review): `upstream.unreachable` carries Node's fetch message, which names the host, and a future error could carry more.
- **`TurnTracker.apply` masks what it stores** (`turns.prompt_text`, `tool_calls.arguments_json`, `tool_calls.result_text`) through `store.mask`, and `result_text` is masked before it is cut to 300 characters (review round 1: a Bash command can carry a bearer token, a read `.env` lands in a tool result; the Global Constraint is masked before any truncation).
- **`src/shape.ts`** (M10.6): `requestShape(body): RequestShape | null` = `{ toolsOffered, toolsBytes, systemBytes, toolNames }`; bytes are UTF-8 (`Buffer.byteLength`); `toolsBytes` is the JSON of the `tools` array (0 without one); system text is Anthropic `system` (string or blocks) plus every `system` / `developer` message, joined with `
` (Claude Code's trailing `role: system` block counts); names from `name` or `function.name`, sorted by code unit. Null for a non-object body; never throws.
- **A request without tools stores `tools_names = ''`** (not NULL), so a side call between two agent requests makes the next agent request write its names again: NULL always means "same as the previous request", never "unknown".
- **`Delta.chars` is the unmasked length; `result_chars` is the masked one** (Review Focus 3). Masking can shorten a secret, so the two differ only when a secret was in the result.
- **Anthropic `tool_result` without `is_error` stores 0**: the API treats absence as false.
- **`textError(text): 0 | 1`** (M10.6 Task 7b, user-approved): OpenAI results carry no flag, so the unmasked text decides: trimmed, it starts with `error` (any case), or it parses as a JSON object (array or nested key: no) whose top-level `error` is set: not absent, null, `false` or `""` (so `error: 0` counts as 1). Approximate both ways: a page that starts with "Error handling in Python…" is flagged, an error worded otherwise is not. Never throws; JSON is parsed only when the text starts with `{`.
- **`Delta.user` is the whole `LatestUser` (`index`, `text`, `key`)**, not only `{ index, key }`: a turn opened by a `tool_results` request (the Skills shape) needs the text for `prompt_text`, which reflection reads.
- **`Delta.user` is optional in the type.** `deltaOf` always sets it; a delta built by hand (tests in `reflect`, `cli`, `compare`, `cost`) leaves it out, and its `user_text` opens a turn with no pair, as before schema 7. That keeps the files outside Stage 1a unchanged; such a turn never matches a later pair.
- **A regenerate joins the turn it repeats** (spec §3): the LibreChat replay now counts 4 turns in chat A (was 5) and the Open WebUI replay 2 (was 3); `replay.test.ts` says so.
- **The record leaves `user` out** (`server.ts`, see server.md): the redactor would mask the 64-hex key.
- **Constructor parameter properties are not used** (`constructor(readonly db)`): Node's strip-only TypeScript mode rejects them, so `node src/cli.ts` could not import the module. Vitest's esbuild transform hides this; the import check in §4 catches it.

## 4. How to test

```bash
npm test
```

Passing output ends with every test file passed (counts change; the suite is the reference). Also run `npm run typecheck` (prints nothing), `npm run check` (prints nothing), and the no-build import check, which must print nothing and exit 0:

```bash
node -e "import('./src/db.ts').then(()=>import('./src/record.ts')).then(()=>import('./src/turns.ts'))"
```

The record tests use `:memory:` and a fresh temp directory per test; the JSONL file is read back from it.

## 5. Known limits

- **Concurrent writes of the same conversation.** Inside one `commons serve` process `write` is synchronous (`DatabaseSync`), so two requests finishing at once are serialised and get distinct `seq` values. Across two processes on the same file (the server and `commons cost`, or two servers) there is no WAL mode and no `busy_timeout`, so the second writer gets `SQLITE_BUSY` at once, the transaction rolls back, and `write` throws `record.write_failed`; the caller must log it, the request row and JSONL line are both lost. The JSONL append happens inside the transaction but is not transactional: a `commit` that fails after the append (disk full, lock lost) leaves a line with no row.
- **`seq` and `last_at` follow completion order, not arrival order.** A slow stream that started first but finished second gets the higher `seq`, and `last_at` is the last written `at`, which can go backwards.
- **A `null` response** (upstream 4xx/5xx, client abort, stream died before any frame) opens, closes or abandons nothing: the request is tagged with the open turn's id if there is one, else `turn_id` is `null`, and no `tool_calls` rows are written or joined. A failed first request therefore has no turn; the client's retry opens it.
- **The pair is position + text, not a message id** (Open WebUI sends none). A client that drops or inserts an earlier message moves `user_index` and opens a new turn for the same message; two requests whose newest person message sits at the same index with the same text are one turn even if the person meant to repeat it (a regenerate cannot be told apart).
- **Only the most recent turn is compared**: a request repeating an older turn's message (after a newer one) opens a new turn.
- **A user message with both person text and `tool_result` blocks** becomes `user_text` (the text opens a new turn); its tool results are not joined, so the previous turn's `tool_calls` rows keep `result_request_id = null`.
- **Tool join** matches every unjoined `tool_calls` row in the conversation with that `tool_use_id`, assuming ids are unique per conversation (Anthropic `toolu_…`, OpenAI `call_…` are). A result whose id was never recorded (the call was in a `null` response) is dropped silently. `result_text` is the first 300 characters of the text blocks only; image or JSON results store `""`.
- **`store_bodies` governs the SQLite columns only.** The JSONL line always carries `request.new` (the person's text or tool results) and `response.content`, even with `store_bodies: none`.
- **Masking happens on the serialised JSON and the delta is parsed back.** If a rule ever changed a string's escaping so the result is not valid JSON, `JSON.parse` throws and the whole write fails with `record.write_failed`. Not seen in tests, not proven impossible.
- **Schema:** no `pragma foreign_keys`, so references are not enforced; no indexes beyond the primary keys and `unique(conversation_id, seq)`; `turns where status = 'open'` is a scan of the conversation's turns (small). The `requests` columns `switched_from` and `compare_group` are never written in M1.
- **Schema 6 is not re-runnable:** its `alter table … add column` lines fail on a file that already has the columns. `migrateTo` runs each version once under the write lock, so only a hand-rolled-back test database meets this; the rollback tests in `test/runs.test.ts` drop the version-6 columns along with the others.
- **Trailing `role: system` skipping applies to both formats**, including OpenAI, where a system message last would be unusual anyway.
- **`origin = 'commons'` rows:** the store writes them like any other and they consume a `seq`; the caller must not call `TurnTracker.apply` for them (spec §9 step 8 says turn inference ignores them; the tracker does not check `origin`).
- **The JSONL `response.content` heuristic** expects a complete (non-streamed) body shape; the stream capture (Task 8) must assemble the final body before passing it as `responseBody`.

## 6. What the next stage needs to know

- Call order per request: `identify` → forward → build `RequestRecord` → `store.write(rec)` → `tracker.apply(conversationId, requestId, seq, deltaOf(body, format), summary)`. Both are synchronous; `apply` writes `turn_id` on the request row itself. Pass the raw body, delta and summary: `write` and `apply` mask internally (the same `redactSecrets` with the config's own keys), so callers never pre-mask, and never cut text before handing it over.
- Pass `response: null` whenever there is no completed response (typed error set, or the stream died); pass a `ResponseSummary` with `stopReason: null` only when the provider finished without reporting one. `ResponseSummary.toolCalls` is read from the assembled response: Anthropic `tool_use` blocks (`id`, `name`, `input`), OpenAI `tool_calls` (`id`, `function.name`, parsed `function.arguments`).
- `RequestRecord.usage` fields must be `null` when the provider did not report them; the store binds them as SQL `NULL` and never substitutes `0`. Same for `costUsd` and `firstByteMs`.
- `RequestRecord.responseBody` for an OpenAI stream must be the assembled non-stream shape (`choices[0].message`) for the JSONL `content` to be filled; otherwise it is `[]`, which is harmless.
- `ownSecrets` is every non-empty `providers.*.key`; `maskSecrets` and `storeBodies` come from `trajectory.mask_secrets` and `trajectory.store_bodies`.
- For `origin: 'commons'` rows (M2), set `purpose` and skip `TurnTracker.apply`.
- M6 stage 2: a chat UI's side call is an `origin: 'client'` row with `purpose: 'side'` and no `TurnTracker.apply`, in its chat when that conversation exists, else in `cv_side`. `write` stores `identity.firstTextHash` in `conversation_meta.first_text_hash` (the conversation's first client row wins). `ownSecrets` is now `ownSecrets(config)`: provider keys and client profile tokens.
- `commons cost` can read either `store.requests(id)` (usage, cost, `turn_id`) or the JSONL file; both carry the same usage numbers.
- Do not use constructor parameter properties or any other TypeScript syntax that strip-only Node rejects (enums, namespaces); run the import check in §4 before committing.
- Routing ladder: `recordDecision` (router.ts) must name the new `route_decisions` columns explicitly; `pool` is a JSON text array; `route_outcomes` never overwrites (the judge adds rows, the latest reflection row is the conversation's outcome). A test that pins the version list or the `route_decisions` column list moves with each new version.
