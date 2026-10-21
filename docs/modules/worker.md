# Module notes: worker

Files: `src/memory/worker.ts`, `src/cli.ts` (`workerDeps`, `commons reflect`, the `serve` wiring), one change in `src/memory/reflect.ts` (the park count). Tests: `test/worker.test.ts`, `test/cli.test.ts` (7 appended). Plan: Tasks 4 and 5 of `docs/superpowers/plans/2026-10-21-m3-reflection.md`; spec §10.2, §10.5 step 1, §10.6, §14, §9 step 8.

## 1. What it does

Picks the conversation to reflect next (quiet, new turns, not parked, not claimed), claims it with one conditional update, runs `reflectConversation`, releases it.
Runs maintenance: linked due scheduled rows promote through `promoteDue`, parentless ones through `saveMemory` then `dropPromoted`, superseded rows past 90 days expire.
`serve` runs both in the background (maintenance at start and hourly, a pick every minute); `commons reflect` runs them once from the CLI.

## 2. What it exports, and who uses it

From `src/memory/worker.ts` (used by `src/cli.ts`):
- `STALE_CLAIM_MS = 600_000`.
- `pickConversation(db, now, quietMinutes): string | null`: not `cv_commons`; `coalesce(last_failure, '')` not `save` / `call`; a turn with `idx > reflected_through`; `max(requests.at)` over `origin = 'client'` rows older than `now − quietMinutes` (a conversation with no client request is never picked); `reflecting_since` null or older than `now − 10 min`; oldest quiet time first, then id.
- `claim(db, conversationId, now): boolean`: `update … set reflecting_since = now where id = ? and (reflecting_since is null or < now − 10 min)`; true when one row changed. `release(db, conversationId)` sets it null.
- `type Maintenance = { promoted; savedFromSchedule; expired; failed }`.
- `maintain(db, save, today, log): Promise<Maintenance>`: on `new MemoryStore(db, (t) => t)` (no second masking): `promoteDue(today)`; for each `dueUnlinked(today)` row, `saveMemory` with `{ kind, title, content, project, valid_from, confidence }` plus `recorded_by` / `source_conversation_id` when not null, then `dropPromoted(id)` (audit `promote`, reason `saved`); a throw logs `memory.promote_failed` (`owner: commons`, `retry: backoff`), counts in `failed`, leaves the row scheduled, and the next row goes on; then `expireSuperseded(today)`.
- `type WorkerDeps = { reflect: ReflectDeps; save: Omit<SaveDeps, "store">; quietMinutes; log(e: TypedError | ReflectionRun | Maintenance) }`.
- `startWorker(deps, { pollMs = 60_000, maintainMs = 3_600_000 }?): { stop(): Promise<void>; tick(): Promise<void> }`: every piece of work (maintenance and ticks, also a `tick()` called by hand) runs on one promise chain, so none overlap; each timer is set after its run ends and is `unref`'d. A throw is logged as `reflection.tick_failed` (`retry: unknown`) and the loop goes on. `stop()` clears the timers and waits for the chain.
- `reflectNow(deps, conversationId): Promise<ReflectionRun | null>`: throws `conversation <id> not found` or `conversation <id> is being reflected` (claim lost); then clears a `save` / `call` `last_failure`, ignores quiet, reflects, releases.

From `src/cli.ts` (not exported):
- `workerDeps(config, db, records): WorkerDeps`, used by `serve` and `reflect`: `ask` = `complete` with `{ model: memory.reflection_model, maxTokens: 2048, purpose: "reflection", timeoutMs: 60_000 }` on `OwnCallDeps` bound to the conversation; `saveDeps(id)` = the shared masking `MemoryStore` plus `ownCalls(config, records, id)`'s judge and `embedOf`; `save` (maintenance) the same bound to `cv_commons`; `mask` = `records.mask`; `failuresDir` = `<data_dir>/reflection-failures`; every log line to stderr as JSON.
- `ownCalls(config, store, conversationId = cv_commons)` now returns `{ own, embedOf, judge }`.
- `commons reflect`: maintenance line `promoted P  from schedule S  expired E  failed F`, then one line per conversation reflected (`<id>  turns <from>-<to>  returned N  saved S  unchanged U  failed F  ok | failure parse|save|call`), or `nothing to reflect`. `commons reflect --now <id>`: the run line (or `nothing to reflect`), then the maintenance line. Exit 2 on a positional argument; 1 when memory is disabled (`memory is disabled in commons.yaml`), the reflection model's provider has no key (`memory.reflection_model <name>: $VAR is not set`), the database is missing (`no conversations recorded in <path>`), the id is unknown, the claim is held elsewhere, or the database stays locked; 0 otherwise, also when a run failed.
- `serve`: when `memory.enabled`, `startWorker(workerDeps(…))` inside the `listen` callback.

## 3. Decisions not in the plan, and why

- **The park count restarts after `reflect --now` (carried from stage 3).** `reflect.ts` now parks when the unbroken streak of `save` / `call` runs on the same `from_turn`, ending with this one, is a multiple of `PARK_AFTER` (was: the latest three all failed). Without it, un-parking only cleared `last_failure` and the next failure re-parked at once. No new column: the streak is read from `reflection_runs`.
- **`reflectNow` claims before it un-parks**, so a lost claim changes nothing (the plan says "clears a parked last_failure first"; first here means before the pass).
- **`commons reflect` keeps each reflected conversation claimed until the command ends**, then releases them all. A failed `call` / `save` run leaves the conversation pickable, so releasing at once would retry it in the same command until it parks.
- **The key error names the variable as written (`$VAR`)**, read back from the YAML text, as `serve`'s config error does; a literal empty key prints `providers.<p>.key`.
- **`reflect` loads the config with `allowMissingKeys`**: only the reflection model's key is required; a judge without a key is silent and an embedding provider without one gives none, as in `memory add`.
- **Maintenance's own calls are recorded under `cv_commons`**: a promoted row is not a conversation's work.

## 4. How to test

```bash
npx vitest run test/worker.test.ts test/cli.test.ts
```

Passes with `Tests  42 passed (42)` (12 + 30). The full gate, `npm test`, prints `Test Files  20 passed (20)` and `Tests  313 passed (313)`; `npm run typecheck` and `npm run check` print nothing after their headers; `node -e "import('./src/memory/worker.ts')"` prints nothing. Worker tests seed rows by SQL with a fixed clock and a scripted `ask`; a `before insert` trigger raising `database is locked` stands in for a failing save. CLI tests spawn `node src/cli.ts` asynchronously against a local `node:http` mock provider, with conversations recorded through `RecordStore` + `TurnTracker`.

## 5. Known limits

- **A write can block `serve` for up to 5 s** (carried 6a): the worker writes in the same process as the request path, and `commons reflect` or `memory add` from another process can hold the lock; `busy_timeout = 5000` waits synchronously. Fixing it needs async SQLite or WAL work.
- **A due scheduled row renders `since <date>` for up to an hour** before maintenance promotes it (carried 6c); `commons reflect` promotes at once.
- **Transcripts lose ASSISTANT lines** with `store_bodies` other than `full` (`response_json` is null); USER and TOOL lines remain.
- **An open turn is reflected as it stands**; requests of that turn that arrive after the pass are not re-read (the watermark is per turn).
- **A parked conversation waits for `commons reflect --now <id>`**; the worker never retries it. After that, it parks again after `PARK_AFTER` more failures in a row.
- **The picker scans `requests` grouped by conversation every minute** (no index on `origin, at`); fine for one person's history, slow on a very large database.
- **`commons reflect` killed mid-run leaves its claims** for up to 10 minutes; the worker skips those conversations until they go stale.
- **A save that commits but whose `dropPromoted` then fails** leaves the scheduled row; next hour's save of it is an exact repeat (`unchanged`), then it is dropped.

## 6. What the next stage needs to know

- M3's milestone end: the live smoke runs `commons reflect --now <id>` after one real Claude Code task through `serve`; the run line and `commons cost <id>` (reflection calls show as overhead in that conversation) are the evidence.
- The request-path query embedding is still recorded under `cv_commons` (`context.md` §5).
- `reflection_runs` is append-only and never pruned; the park check reads every run of the current `from_turn`.
