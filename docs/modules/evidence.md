# Module notes: evidence (stage 1a)

Files: `src/db.ts` (migration 1), `src/runs.ts`, `src/events.ts`; changes in `src/record.ts`, `src/server.ts`, `src/cli.ts`, `src/llm.ts`, `src/identity.ts`, `src/context.ts`, `src/forward.ts`, `src/redact.ts`, `src/translate/*.ts`, `src/memory/worker.ts`, `test/helpers/mock-upstream.ts`. Tests: `test/runs.test.ts` (6), `test/events.test.ts` (3), appended to `server.test.ts` (6), `record.test.ts` (2), `llm.test.ts`, `redact.test.ts`, `worker.test.ts` (1 each), `translate.test.ts` (2). Fixture: `test/fixtures/m5-db.sql`. Plan: Tasks 1–3 of `docs/superpowers/plans/2026-10-22-m6-evidence-chat-dashboard.md`; M6 spec §4, §5, §9.1, §11.2, §12.

## 1. What it does

Every process that opens the database records an engine run (version, git sha, config hash without secrets, the catalog's prices) and migrates the file to schema version 1 (every §9.1 table, WAL, a legacy run owning pre-M6 rows).
Errors, pre-forward refusals and maintenance results go through one event sink: the stderr line as before, plus an `events` row, masked and capped per code per hour.
Every request row gets a `request_meta` row in the same transaction: ok, run, provider kind, route and identity source, translation (dropped fields, parse fault), masking count and the timing split.

## 2. What it exports, and who uses it

From `src/db.ts`:
- `SCHEMA_VERSION = 1`; `openDb(path): DatabaseSync` (signature unchanged): `busy_timeout 5000`, `journal_mode = wal` on a file (not `:memory:`), the M1–M5 schema, then each migration once. Migration 1 runs under `begin immediate` and re-reads `schema_version` inside it, so two processes opening one file apply it once. It creates the §9.1 tables and indexes as written, the legacy run (`run_legacy`, kind `cli`, command `legacy`, version `pre-M6`, `config_hash ''`, `price_json '{}'`), `request_meta` for every request (legacy run, `ok = error_json is null`, `provider_kind 'unknown'`) and `conversation_meta` for every conversation (`project_source 'unknown'`).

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

Request meta (`src/record.ts`): `RequestMeta`, `RequestRecord.meta?`, `Opts.runId?` (default `LEGACY_RUN`). `write` inserts the request row, then `request_meta`, then `conversation_meta` (insert or ignore: the first write of a conversation wins), then the JSONL line, then commits; any failure rolls back all of it as `record.write_failed`. Columns and who fills them:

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

Timing (server, `performance.now()` from arrival, before the body is read): `identity_ms` around `identify`, `route_ms` around the route step, `context_ms` / `embed_ms` from `ContextResult`, `commons_ms` arrival → just before `forward`. Parts are floored and the total ceiled, so `commons_ms ≥ identity_ms + route_ms` holds in whole milliseconds.

`Identity.source?` and `Identity.projectSource?` (`header` / `cwd` / `none`) are set by `identify`; `conversation_meta.project_source` is `projectSource ?? "none"`. `redactCount(text, own)` returns the masked text and the count (`redactSecrets` is its `.text`). `toOpenAIRequest(body, dropped?)`, `toAnthropicMessage(body, model, dropped?)`, `anthropicStream(model, dropped?)`, `prepareBody(req, dropped?)` push unique names; output bytes do not change. `ContextResult.contextMs` and `embedMs` (see §3).

## 3. Decisions not in the plan, and why

- **`Identity.source` is optional** (`source?:`), not required as pinned: five M1–M5 test files build `Identity` literals without it and must type-check unchanged. `identify` always sets it; own calls leave it unset (their meta has no identity source).
- **`ContextResult.contextMs` / `embedMs` are non-enumerable properties** on the result `applyContext` returns: M2's context tests compare the whole result with `toEqual`, which ignores non-enumerable keys. The type has both fields as pinned; reading them works; a spread `{ ...ctx }` drops them.
- **`embed_ms` is null when the embedding did not finish inside the context budget** (the timeout path returns first), and null when no embedding was asked.
- **The CLI calls `startRun` from Task 1's commit**, not Task 2's: under WAL a reader is no longer blocked by another connection's `begin exclusive`, so the two M1 "database locked" CLI tests only keep failing with `database is locked` because the command now writes its run first (it waits `busy_timeout`, then exits 1 with that one line, as they pin).
- **`record.test.ts` "schema creates the M1 and M2 tables"** pins the exact table list; it now lists the §9.1 tables too (still exact). The only M1–M5 test edited.
- **The forward's error and parse-fault log lines move after the record write** so their events carry the request id; their stderr text is unchanged, only their order relative to a `record.write_failed` line.
- **Mock upstream gains `frames`** (rewrite a streamed answer's frames) so a server test can inject an unparseable frame; `startCommons` creates an engine run and a real sink (stderr off) and returns `run` and `events()`.
- **`maintenance.failed`** is emitted beside the existing `memory.promote_failed` error event (the log line stays for stderr), so one failed promotion is two events of two kinds.

## 4. How to test

```bash
npm test
```

Passing output ends with `Tests  445 passed (445)` (23 new in this stage: 7 runs, 3 events, 6 server, 2 record, 2 translate, 1 each llm, redact, worker; plus the extended table-list test). Also `npm run typecheck` and `npm run check` (nothing besides the npm banner), and `node -e "import('./src/runs.ts')"`, `node -e "import('./src/events.ts')"` (print nothing). The file-db tests in `runs.test.ts` take a few seconds on Windows; the busy-timeout test holds a write lock from a worker thread for 300 ms.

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

## 6. What the next stage needs to know

- Stage 1b passes `source` / `onDecision` to the store and `saveMemory`, writes `memory_audit_meta`, `save_decisions`, `context_items`, `reflection_run_meta`; the tables exist. Pass `reflectionRunId` on `OwnCallDeps` for reflection's own calls and `meta.lostRace` from the server when a `context_blocks` insert loses.
- Task 7 prices with `engine_runs.price_json` per row and `request_meta.provider_kind`; legacy rows are `unknown` only when their served model is not in the catalog.
- Stage 2 adds `clients` to `Config` (already stripped of `token` by `configHash`), `Identity.source` values `chat` / `chat_header`, `projectSource` `profile`, and `meta.profile` / `uiMemory`; `conversation_meta.profile` comes from the first write of the conversation.
- The `auth` refusal (Stage 2) goes through `ServerDeps.event` with kind `auth` or `refusal` as that task pins; `dashboard.*` kinds are in `EventKind` already.
- One failed promotion is two events: `memory.promote_failed` (kind `error`) and `maintenance.failed` (kind `maintenance`); a metric such as `promote_failures` counts one of them, never both.
- Dashboard queries read `request_meta.ok`, never `error_json` (§11.2); `requests_metrics` is created.
