# Module notes: evidence (stages 1a, 1b)

Files: `src/db.ts` (migration 1), `src/runs.ts`, `src/events.ts`; changes in `src/record.ts`, `src/server.ts`, `src/cli.ts`, `src/llm.ts`, `src/identity.ts`, `src/context.ts`, `src/forward.ts`, `src/redact.ts`, `src/translate/*.ts`, `src/memory/worker.ts`, `test/helpers/mock-upstream.ts`. Tests: `test/runs.test.ts` (6), `test/events.test.ts` (3), appended to `server.test.ts` (6), `record.test.ts` (2), `llm.test.ts`, `redact.test.ts`, `worker.test.ts` (1 each), `translate.test.ts` (2). Fixture: `test/fixtures/m5-db.sql`. Plan: Tasks 1–3 of `docs/archive/plans/2026-10-22-m6-evidence-chat-dashboard.md`; M6 spec §4, §5, §9.1, §11.2, §12.

## 1. What it does

Every process that opens the database records an engine run (version, git sha, config hash without secrets, the catalog's prices) and migrates the file to schema version 1 (every §9.1 table, WAL, a legacy run owning pre-M6 rows).
Errors, pre-forward refusals and maintenance results go through one event sink: the stderr line as before, plus an `events` row, masked and capped per code per hour.
Every request row gets a `request_meta` row in the same transaction: ok, run, provider kind, route and identity source, translation (dropped fields, parse fault), masking count and the timing split.

## 2. What it exports, and who uses it

From `src/db.ts`:
- `SCHEMA_VERSION = 8` (stage 3a review: version 2 below; stage 3b: version 3; M10.6: version 4; M11: version 5; version 6: ladder decision columns and `route_outcomes`; version 7: turn key and user index on `turns` (memory Stage 1); version 8: `route_judgments` and the Jev decision columns); `migrateTo(db, version)` (M10.6): the base schema, then each migration up to `version`, once, under the same lock and re-read (`openDb` calls it with `SCHEMA_VERSION`; tests build an older file with it); `openDb(path): DatabaseSync` (signature unchanged): `busy_timeout 5000`, `journal_mode = wal` on a file (not `:memory:`), the M1–M5 schema, then each migration once. Migration 1 runs under `begin immediate` and re-reads `schema_version` inside it, so two processes opening one file apply it once. It creates the §9.1 tables and indexes as written, the legacy run (`run_legacy`, kind `cli`, command `legacy`, version `pre-M6`, `config_hash ''`, `price_json '{}'`), `request_meta` for every request (legacy run, `ok = error_json is null`, `provider_kind 'unknown'`) and `conversation_meta` for every conversation (`project_source 'unknown'`).

From `src/runs.ts` (used by `cli.ts` for `serve` and every command that opens the db, and by the test helper):
- `LEGACY_RUN = "run_legacy"`; `type EngineRun = { id, kind, command, version, configHash }`.
- `configHash(config)`: sha256 hex of the config JSON with keys sorted at every depth, every `providers.*.key` and `clients.*.token` (Stage 2 profiles) removed.
- `priceSnapshot(config)`: model name → price, priceless models omitted.
- `startRun(db, config, kind, command, now?)`: inserts `engine_runs` (`run_` + 16 hex, version from `package.json`, `git_sha` from `.git/HEAD` or the loose ref it names, else null), then `backfill`. The CLI's command is the command name (`cost`, `reflect`, `compare`), `memory <sub>` for memory, null for `serve`.
- `backfill(db, config)`: idempotent; the legacy run's `price_json '{}'` becomes `priceSnapshot(config)` (once: a later price edit does not change it); legacy `request_meta` rows of kind `unknown` whose `served_model` is a catalog model take that provider's kind.

From `src/events.ts`:
- `EventKind`, `EventInput`, `EVENT_CAP_PER_HOUR = 100`, `EventSink = { event(e), log(e, ids?) }`.
- `eventSink(db, runId, mask, { cap?, stderr?, now? })`: `event` inserts one `events` row (`ev_` + 16 hex, `message` and `json` masked), never throws (a failed insert prints one `events.write_failed` JSON line to stderr). The cap counts per code (the kind when there is none) per UTC hour per sink: the first drop inserts one `events.capped` row of the dropped event's kind with `json {code, dropped: 1}`, later drops update its count; the counts reset when the hour changes. `log(e, ids)` prints `JSON.stringify(e)` to stderr exactly as every caller did before, then an event of kind `error` with code, owner, retry, message, the ids, and any other TypedError fields (`status`, `length`) as `json`.
- Users: `serve` passes `sink.log` as the server's, context's, own calls' and worker's log and `sink.event` as `ServerDeps.event` and `WorkerDeps.event`; `reflect`, `memory`, `compare` use `sink.log` for own calls. Worker log lines that are not TypedErrors (a reflection run, maintenance counts) stay stderr-only.

`ServerDeps.event?(e)`: each pre-forward refusal (`not_found`, `request_too_large`, `invalid_json`, `invalid_request`, `model_unresolved`, `format_unsupported`, `not_found_error` for count_tokens) is one `refusal` event, owner `client`, with the conversation id once identity has run. `ServerDeps.log` gains `ids`: the forward's error and parse fault, and a record failure, are logged after the write with `{ conversationId, requestId }`.

`WorkerDeps.event?` and `maintain(..., event?)`: each maintenance pass emits `maintenance.done` (kind `maintenance`, `json` = the `Maintenance` counts, also still printed to stderr); a failed promotion emits `maintenance.failed` with `refId` = the scheduled row, beside its `memory.promote_failed` error event.

Request meta (`src/record.ts`): `RequestMeta`, `RequestRecord.meta?`, `Opts.runId?` (default `LEGACY_RUN`). `write` inserts the request row, then `request_meta`, then, for a client row, `conversation_meta` (insert or ignore: the first client write of a conversation wins; an own call such as a request-path embedding written first writes none), then the JSONL line, then commits; any failure rolls back all of it as `record.write_failed`. Columns and who fills them:

| column | filled by |
|---|---|
| `run_id` | the store's `runId` |
| `ok` | `write`: 0 when the record has an error |
| `provider_kind` | server: `resolved.provider.kind`; own calls: the provider's kind; else `unknown` |
| `identity_source` | server: `identity.source` (`session_header`, `metadata`, `key`); NULL on own calls |
| `route_source` | server: `alias` for `commons-auto` and configured aliases, `catalog`, `passthrough` (`resolved.source`); NULL on own calls |
| `translated`, `dropped_fields` | server from `Captured.translated` / `droppedFields` (JSON array, NULL when empty) |
| `parse_fault` | server: `captured.parseFault.code` |
| `identity_ms`, `route_ms`, `context_ms`, `embed_ms`, `commons_ms` | server (below) |
| `redactions` | `write`: values masked across the bodies this write stores (request and response under `full`, the delta unless `none`, the error) |
| `reflection_run_id` | own calls: `OwnCallDeps.reflectionRunId` (Stage 1b passes it) |
| `profile`, `lost_race`, `ui_memory` | not set yet (Stages 1b/2): NULL, 0, 0 |
| `context_status` (schema v2) | `write`: the delta's `context.status` (`ok`, `cached`, `empty`, `timeout`, `error`, `skipped`), NULL when no context ran (memory off, side calls, own calls) |

Timing (server, `performance.now()` from arrival, before the body is read): `identity_ms` around `identify`, `route_ms` around the route step, `context_ms` / `embed_ms` from `ContextResult`, `commons_ms` arrival → just before `forward`. Parts are floored and the total ceiled, so `commons_ms ≥ identity_ms + route_ms` holds in whole milliseconds.

`Identity.source?` and `Identity.projectSource?` (`header` / `cwd` / `none`) are set by `identify`; `conversation_meta.project_source` is `projectSource ?? "none"`. `redactCount(text, own)` returns the masked text and the count (`redactSecrets` is its `.text`). `toOpenAIRequest(body, dropped?)`, `toAnthropicMessage(body, model, dropped?)`, `anthropicStream(model, dropped?)`, `prepareBody(req, dropped?)` push unique names; output bytes do not change. `ContextResult.contextMs` and `embedMs` (see §3).

### Stage 1b: memory, retrieval, reflection, pricing

Files: `src/memory/store.ts`, `save.ts`, `search.ts`, `reflect.ts`, `worker.ts`, `src/context.ts`, `src/server.ts`, `src/record.ts`, `src/cost.ts`, `src/cli.ts`, `src/runs.ts` (shared SQL only). Plan: Tasks 4–7.

| table | written by | when |
|---|---|---|
| `memory_audit_meta` | `MemoryStore` (each audit row of a call given a `source`) | `cli` (memory add/delete/restore/move), `reflection` (reflection saves), `maintenance` (promotion, drop, expiry, the promotion's save), `correction` (`correct`, default), `dashboard` (Stage 3) |
| `save_decisions` | `writeDecision(db, runId, d)` from `SaveDeps.onDecision` | every `saveMemory` call (its outcome, or `failed` with the error's code), every `correctMemory`, every invalid reflected item (`invalid`, `reflection.invalid_item`); `run_id` is the process's engine run, `reflection_run_id` the reflection run |
| `context_items` | server, `RecordStore.writeContextItems` after `write` (fail-open, `record.context_items_failed`) | the request whose retrieval produced the block: every hit and up to 8 below-floor rows with rank, score, cosine, keyword, injected; on a lost race the winner's ids with rank only |
| `request_meta.lost_race` | server from `ContextResult.lostRace` | 1 when this request's `context_blocks` insert lost |
| `request_meta.reflection_run_id` | own calls of a run (reflection, judge, embedding) through `OwnCallDeps.reflectionRunId` | `cli.ts` binds it in `ask` and `saveDeps` |
| `reflection_run_meta` | `reflectConversation`, in the run row's transaction | every run: `promptHash(system)`, `raw_reply_path` (relative to `data_dir`) when a parse failure kept the reply |

Request-path embeddings are `origin = 'commons'`, `purpose = 'embedding'` rows **in the client's conversation** (review point 3): `requestEmbedOf(own, embedding)` (`src/context.ts`) binds each call to the id `applyContext` passes; such a row takes a `seq` before the client's row of that request and counts in `request_count`. `saveMemory`'s embeddings with no id stay under the own deps' conversation (`cv_commons` for the CLI and maintenance).

Pricing: `RecordStore.pricedRows(conversationId)` joins each row's `request_meta.provider_kind` and its run's `engine_runs.price_json`; `priceRequests` prices a row with the snapshot's entry for its served model (the catalog only for a row with no `request_meta`), and reads the usage format from the provider kind (the catalog lookup only for kind `unknown`). `commons cost` uses it; `compare` still passes plain rows (catalog prices of now).

Schema version 2 (stage 3a review round 1): `request_meta.context_status text` (nullable), backfilled once from `json_extract(requests.delta_json, '$.context.status')`; indexes `requests_window` (by `at`, covering every column the dashboard's windows read), `requests_conversation` (by `conversation_id, seq`, covering timelines and per-conversation figures), `turns_start(conversation_id, started_seq)`, `request_meta_reflection(reflection_run_id)` (partial). Same `begin immediate` and re-read as migration 1. The backfill reads every row's `delta_json` once, so the first start of an M6 build on a large database is slow (the column sits after the bodies: every row's overflow pages are walked), and the request path waits for it (`openDb` runs before `listen`).

Schema version 3 (stage 3b, the `memory_baseline` spec change): `annotations` is rebuilt so its `label` check allows `memory_baseline`: a new table with the same columns in the same order (`annotations_v3`), every row copied, the old table dropped, the new one renamed, `annotations_target` recreated. SQLite cannot alter a check constraint in place; nothing references `annotations`. Same `begin immediate` and re-read as migration 1, so a rerun is a no-op.

Schema version 4 (M10.6 §3, §6.1): `request_meta` gains `tools_offered`, `tools_bytes`, `system_bytes` (integers) and `tools_names` (text); `tool_calls` gains `result_chars` (integer) and `result_error` (integer, check 0 or 1). All nullable, no backfill: rows recorded before it stay NULL (metrics say `recorded before M10.6`). `annotations` is rebuilt again as in version 3 (`annotations_v4`, rows and `annotations_target` kept) so its `label` check allows `benchmark`. Who fills the columns: record-and-turns.md.

## 3. Decisions not in the plan, and why

- **`Identity.source` is optional** (`source?:`), not required as pinned: five M1–M5 test files build `Identity` literals without it and must type-check unchanged. `identify` always sets it; own calls leave it unset (their meta has no identity source).
- **`ContextResult.contextMs` / `embedMs` are non-enumerable properties** on the result `applyContext` returns: M2's context tests compare the whole result with `toEqual`, which ignores non-enumerable keys. The type has both fields as pinned; reading them works; a spread `{ ...ctx }` drops them.
- **`embed_ms` is null when the embedding did not finish inside the context budget** (the timeout path returns first), and null when no embedding was asked.
- **The CLI calls `startRun` from Task 1's commit**, not Task 2's: under WAL a reader is no longer blocked by another connection's `begin exclusive`, so the two M1 "database locked" CLI tests only keep failing with `database is locked` because the command now writes its run first (it waits `busy_timeout`, then exits 1 with that one line, as they pin).
- **`record.test.ts` "schema creates the M1 and M2 tables"** pins the exact table list; it now lists the §9.1 tables too (still exact). The only M1–M5 test edited.
- **Schema version 2 edits two stage-1a tests on purpose** (manager decision, stage 3a review): `runs.test.ts` "fresh db: schema_version has 1 …" now expects `SCHEMA_VERSION` 2 and rows 1 and 2, "openDb twice on one file …" two rows.
- **The forward's error and parse-fault log lines move after the record write** so their events carry the request id; their stderr text is unchanged, only their order relative to a `record.write_failed` line.
- **Mock upstream gains `frames`** (rewrite a streamed answer's frames) so a server test can inject an unparseable frame; `startCommons` creates an engine run and a real sink (stderr off) and returns `run` and `events()`.
- **`maintenance.failed`** is emitted beside the existing `memory.promote_failed` error event (the log line stays for stderr), so one failed promotion is two events of two kinds.

Stage 1b:

- **`MemoryHit.keyword` is optional** in the type (pinned `keyword: number`): `test/context.test.ts` builds `MemoryHit` literals without it and must type-check unchanged. `searchMemories` always sets it (1 for an FTS hit, else 0; keyword-only hits 1).
- **`ContextResult.candidates` / `lostRace` and `Parsed.invalidItems` are non-enumerable**, as `contextMs` was: M2's context tests and M3's parse tests compare whole results with `toEqual`.
- **The reflection run id keeps M3's `ref_` prefix** (pinned `rr_`): `reflect.test.ts` pins `^ref_[0-9a-f]{16}$`. It is made before the first call and is the `reflection_runs` id, as pinned.
- **The kept raw reply keeps M3's name `<conversation>-<from_turn>.txt` the first time**; a repeat on the same `from_turn` (the file exists) is written as `<conversation>-<from_turn>-<runId>.txt` instead of overwriting (pinned: always the run-id name). Two M3 tests read the old name (`reflect.test.ts`, `cli.test.ts`). `raw_reply_path` always names the file written.
- **`writeDecision` never throws** (one `decision.write_failed` JSON line on stderr): a lost decision must not turn a committed save into a failure the caller counts.
- **The test for own-call rows carrying `reflection_run_id` is in `cli.test.ts`**, not `reflect.test.ts`: the binding lives in `cli.ts`'s worker deps; `reflect.test.ts` checks that `ask` and `saveDeps` get the run id and the meta row.
- **`CostResult.side` is printed** as a `side` line by `renderCostTable` when non-zero (otherwise side spend would vanish from the table); side rows are left out of the cache-hit share too, which reads agent prompt tokens.
- **`test/runs.test.ts`'s EXPLAIN test** now checks `BACKFILL_KIND_SQL`, the statement `backfill` runs (carried nit from 1a).

- **Schema version 3 edits stage 1a and 3a tests on purpose** (stage 3b): `runs.test.ts` "fresh db …" expects `SCHEMA_VERSION` 3 and rows 1–3, "openDb twice on one file …" three rows, and "schema version 2 …" rolls back with `version >= 2` (it deleted only version 2, so the newer version row would have stopped the migration) and expects version 3 at the end and on the M5 fixture.
- **Schema version 4 edits the same `runs.test.ts` tests on purpose** (M10.6 Task 2): versions 1–4 and four rows; "schema version 2 …" and "schema version 3 …" also drop the six version-4 columns and delete `version >= 2` / `>= 3` before reopening (`alter table … add column` cannot rerun on a column that exists).

## Schema map (version 8)

Where each table came from, who writes it and who reads it. Dashboard reads go through `src/dashboard/queries.ts`, `metrics.ts`, `routing.ts` and `sensors.ts`; none reads a body column.

| Table | Since | Written by | Read by |
|---|---|---|---|
| `conversations` | base | `record.ts` (upsert), `turns.ts` (turn_count), `router.ts` (binding), `memory/reflect.ts`, `memory/worker.ts` (reflection state) | server, worker, dashboard, `cost` |
| `requests` | base | `record.ts` (`turn_id` by `turns.ts`) | everything: dashboard, `cost`, `compare`, reflection |
| `turns`, `tool_calls` | base (`turn_key`, `user_index` v7; `result_chars`, `result_error` v4) | `turns.ts` | dashboard Conversations and Tools, reflection |
| `memories`, `memories_fts`, `memory_audit`, `memory_saves` | base | `memory/store.ts`, `memory/save.ts` | `memory/search.ts`, context injection, dashboard Memories |
| `context_blocks` | base | `context.ts` | `context.ts` (byte-for-byte re-insertion) |
| `reflection_runs` (`outcome_missing` v6) | base | `memory/reflect.ts` | dashboard Reflection, sensors |
| `engine_runs` | 1 | `runs.ts` (`startRun`, `addRunPrice`, `backfill`) | `cost.ts` via `pricedRows` (price snapshot) |
| `events` | 1 | `events.ts` (the one sink) | dashboard Errors and Inbox, sensors |
| `request_meta` (`context_status` v2; tool shape v4) | 1 | `record.ts`, `runs.ts` (backfill) | metrics, `cost.ts` (provider kind) |
| `conversation_meta` | 1 | `record.ts` (the client's first row) | dashboard, profiles reports |
| `memory_audit_meta`, `save_decisions`, `reflection_run_meta`, `context_items` | 1 | `memory/store.ts`, `memory/save.ts`, `memory/reflect.ts`, `record.ts` | dashboard Memories and Reflection, retrieval evals |
| `annotations` (rebuilt v3 and v4 for new labels) | 1 | `dashboard/actions.ts` | dashboard Annotations, `eval.ts` |
| `eval_runs`, `eval_results` | 1 | `eval.ts` | dashboard Annotations |
| `route_decisions` (ladder columns v6; Jev columns v8) | 5 | `router.ts` | dashboard Cost and Routing |
| `route_outcomes` | 6 | `judge.ts`, `memory/reflect.ts` | dashboard Routing |
| `route_judgments` | 8 | `router.ts` | dashboard Routing (Jev section) |

Indexes added without a version (created on every open when missing): `DASHBOARD_INDEXES` in `src/db.ts`. A new table takes the next number; check `SCHEMA_VERSION` first.

## 4. How to test

```bash
npm test
```

Passing output ends with every test file passed (counts change; the suite is the reference). Also `npm run typecheck` and `npm run check` (nothing besides the npm banner), and `node -e "import('./src/runs.ts')"`, `node -e "import('./src/events.ts')"` (print nothing). The file-db tests in `runs.test.ts` take a few seconds on Windows; the busy-timeout test holds a write lock from a worker thread for 300 ms.

## 5. Known limits

- **Legacy rows stay thin:** `request_meta` for pre-M6 rows has only `run_id`, `ok`, `provider_kind` (catalog kind after `backfill`, else `unknown`) and defaults; timings, sources, `redactions`, `dropped_fields` are NULL. `conversation_meta.project_source` is `unknown`, also for a pre-M6 conversation that continues after M6 (insert or ignore keeps the first row). No `context_items` and no `memory_audit_meta` for old rows.
- **The legacy price snapshot is the catalog of the first M6 start**, not the prices the old rows were really charged at.
- **`backfill` runs on every start.** It first checks for a legacy row still `unknown` (`limit 1`; a full read of `request_meta` when there is none, since `run_id` has no index) and returns when there is none; otherwise one update per catalog model over `request_meta`, each row's served model read by primary key (the test asserts with `EXPLAIN QUERY PLAN` that `requests` is never scanned). Legacy rows whose served model is not in the catalog stay `unknown` and keep the updates running on each start.
- **`git_sha` reads loose refs only**: a branch that lives only in `packed-refs` gives null.
- **The cap is per sink, in memory:** two processes each get 100 per code per hour, and a restart starts the count again.
- **`commons_ms` starts before the body is read**, so a slow upload counts as Commons time.
- **`redactions` counts values masked across all bodies this write stores** (request, response, delta, error, as storage allows), each masked separately: one secret present in both `request_json` and `delta_json` under `full` counts twice. A Cookie header counts once however many cookies it masks.
- **`dropped_fields` names** are top-level keys, `cache_control` (any depth of system, messages, tools; a tool schema property named `cache_control` counts too), `block:<type>`, `tool:<name>`, `reasoning`; a `tool_choice` the mapping cannot express is not named.
- Every read-only CLI command now writes an `engine_runs` row; on a locked database it waits `busy_timeout` (5 s) and then fails as before.

- **A row's price is frozen with its run.** A model priced after a run started stays `unknown` for that run's rows (the snapshot has no entry); `--input/--output` overrides still apply. Rows without `request_meta` (inserted by hand) price at today's catalog.
- **`save_decisions` keeps the outcome, not the item**: an invalid reflected item records only `reflection.invalid_item`, not its text or the zod reason (`Parsed.invalidItems` has both, in memory only).
- **Context items are written after the response**, with the request row; a request that fails to record writes none, and a below-floor list is cut at 8 rows.
- **A lost race's items have score 0 and null cosine/keyword**: the winner's scores were never seen by this request.

## 6. What the next stage needs to know

- Stage 3's dashboard writes pass `source: "dashboard"` to the store and `saveMemory` and `onDecision: (d) => writeDecision(db, runId, d)`; a correction is `correctMemory` (source `correction`), whose `MemoryConflictError.liveId` is the 409's live memory.
- Metrics price with `pricedRows`-shaped rows (`provider_kind`, `price_json`) through `priceRequests`; `CostResult.side` is the client's side calls, left out of `agent`.
- Stage 2 adds `clients` to `Config` (already stripped of `token` by `configHash`), `Identity.source` values `chat` / `chat_header`, `projectSource` `profile`, and `meta.profile` / `uiMemory`; `conversation_meta.profile` comes from the first client write of the conversation.
- The `auth` refusal (Stage 2) goes through `ServerDeps.event` with kind `auth` or `refusal` as that task pins; `dashboard.*` kinds are in `EventKind` already.
- One sensor alert in `serve` is two events (memory Stage 1c): the worker's log line becomes kind `error` with the `sensor.*` code (`lineLog`), and the worker writes kind `sensor` with the same code (`sensors.md`).
- One failed promotion is two events: `memory.promote_failed` (kind `error`) and `maintenance.failed` (kind `maintenance`); a metric such as `promote_failures` counts one of them, never both.
- M6.5 Stage 1: `EventKind` gains `"discovery"` with codes `discovery.ok { provider, count }`, `discovery.failed { provider, reason }`, `discovery.cache_ignored { provider, reason }` (all `json`, no `message`; emitted by `Discovery` through its `event` dep, discovery.md). `runs.ts` gains `addRunPrice(db, runId, model, price)`: one `update engine_runs set price_json = json_set(price_json, ?, json(?)) where id = ? and json_type(price_json, ?) is null` with the path `$."<model>"` (`JSON.stringify` quoting, so `.`, `:`, `/` and `"` stay in the key); adds a key only when absent, never changes one, an unknown run id is a no-op (C3, Review Focus 5). Schema stays 3.
- M7 Stage 3 (Task 4): `EventKind` gains `"fallback"` with codes `fallback.rate_limited`, `fallback.unavailable`, `fallback.unreachable` (a first attempt that failed before its first byte) and `fallback.cooldown` (a cool bound model skipped before any call), all `json: { from, to, status, retry_after, tier }`, `requestId` and `conversationId` of the row the answering attempt wrote (the trace id is the request id); emitted by `server.ts` after the write (fallback.md). The dashboard's `models` route counts them per `from` through `events_kind_at`, and the Errors page lists them by kind (whole-branch review). No schema change.
- M7 Stage 5 (Task 8): `EventKind` gains `"hook"` with codes `hook.session_end` (`conversationId`, `json: { reason, queued }`; `reason` is the hook's `clear | resume | logout | prompt_input_exit | other`, `queued` whether the worker took a new pass) and `hook.unknown_session` (no conversation id, no `json`: the hook's `session_id` is an identifier like the header and is never recorded). Both through `ServerDeps.event` from the `/v1/hooks/claude-code` route (`server.md` §2); the Errors page lists them by kind as any other event.
- M7.5: `EventKind` gains `"tool"` with the one code `tools.reach` (`json: { tool, ms, ok, exit, client }`: the operation id, the run's duration, whether the answer was a 200 with `ok: true`, the exit code or null, the matched profile name), one per `/tools` POST that reached the runner; a 502 or 504 is also an `error` event `tools.failed` (`owner: commons`, `retry: unknown`), and a `/tools` request without a profile token an `auth` event `tools.auth` (`owner: client`). All through `ToolsDeps.event` (the sink) from `src/tools/server.ts` (tools.md). No schema change.
- M7 Stage 2 (Task 3): `EventKind` gains `"reflection"`; its one code is `reflection.results_withheld` (`refId` = the reflection run id, `conversationId`, `json: { count, names }`), emitted by `reflectConversation` through `ReflectDeps.event` (the worker's `sink.event`) once per run that withheld a listed tool's result (`reflect.md`). No schema change: `events.kind` has no check constraint.
- Dashboard queries read `request_meta.ok`, never `error_json` (§11.2); `requests_metrics` is created.
- M10.6 Stage 1: schema 4 (above). Metrics read the new columns (`request_meta.tools_*`, `system_bytes`, `tool_calls.result_*`), never `request_json`; `tools_names` is NULL when unchanged, so the names in effect for a row are the conversation's latest non-NULL value at or before it. M11 takes schema 5, M13 6.

Schema version 5 (M11 §6.4, Amendment A): table `route_decisions(id, conversation_id → conversations, at, tier check fast|balanced|code|deep, model, decided_by check model|rules|cap|upgrade|signal, reason, confidence real null, classifier_request_id null)`, indexes `route_decisions_conv(conversation_id, at)` and `route_decisions_at(at)`; `if not exists`, so a rerun after a test deletes version rows is a no-op. No message text: `reason` is the classifier's sentence or a rule name. Event kind `route`: `route.signal`, `route.cap_reached` (smart-route.md).
