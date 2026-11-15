# Module notes: worker

Files: `src/memory/worker.ts`, `src/cli.ts` (`workerDeps`, `commons reflect`, the `serve` wiring), one change in `src/memory/reflect.ts` (the park count). Tests: `test/worker.test.ts`, `test/cli.test.ts` (7 appended). Plan: Tasks 4 and 5 of `docs/superpowers/plans/2026-10-21-m3-reflection.md`; spec §10.2, §10.5 step 1, §10.6, §14, §9 step 8.

## 1. What it does

Picks the conversation to reflect next (quiet, new turns, not parked, not claimed), claims it with one conditional update, runs `reflectConversation`, releases it.
Runs maintenance: linked due scheduled rows promote through `promoteDue`, parentless ones through `saveMemory` then `dropPromoted`, superseded rows past 90 days expire.
`serve` runs both in the background (maintenance at start and hourly, a pick every minute); `commons reflect` runs them once from the CLI.

## 2. What it exports, and who uses it

From `src/memory/worker.ts` (used by `src/cli.ts`):
- `STALE_CLAIM_MS = 600_000`.
- `pickConversation(db, now, quietMinutes, skip = []): string | null`: not `cv_commons`; `coalesce(last_failure, '') != 'save'`; not in `skip`; not when its latest `reflection_runs` row failed with `call` at or after `now − quietMinutes` (backoff: an outage costs one call per conversation per quiet period); a turn with `idx > reflected_through`; `max(requests.at)` over `origin = 'client'` rows older than `now − quietMinutes` (a conversation with no client request is never picked); `reflecting_since` null or older than `now − 10 min`; oldest quiet time first, then id.
- `claim(db, conversationId, now): boolean`: `update … set reflecting_since = now where id = ? and (reflecting_since is null or < now − 10 min)`; true when one row changed. `release(db, conversationId)` sets it null.
- `type Maintenance = { promoted; savedFromSchedule; expired; failed }`.
- `maintain(db, save, today, log): Promise<Maintenance>`: on `new MemoryStore(db, (t) => t)` (no second masking): `promoteDue(today)`; for each `dueUnlinked(today)` row, `saveMemory` with `{ kind, title, content, project, valid_from, confidence }` plus `recorded_by` / `source_conversation_id` when not null, then `dropPromoted(id)` (audit `promote`, reason `saved`); a throw logs `memory.promote_failed` (`owner: commons`, `retry: backoff`), counts in `failed`, leaves the row scheduled, and the next row goes on; then `expireSuperseded(today)`.
- `type WorkerDeps = { reflect: ReflectDeps; save: Omit<SaveDeps, "store">; quietMinutes; log(e: TypedError | ReflectionRun | Maintenance) }`.
- `startWorker(deps, { pollMs = 60_000, maintainMs = 3_600_000 }?): { stop(): Promise<void>; tick(): Promise<void> }`: every piece of work (maintenance and ticks, also a `tick()` called by hand) runs on one promise chain, so none overlap; each timer is set after its run ends and is `unref`'d. A throw is logged as `reflection.tick_failed` (`retry: unknown`) and the loop goes on. `stop()` clears the timers and waits for the chain.
- M10 Stage 1b: a pass reflects at most four chunks of 12,000 characters (`reflect.md` §2); when the conversation holds more, `reflected_through` stops at the last chunk's `toTurn`, so the picker (unchanged: it wants a turn with `idx > reflected_through`) takes the conversation again on a later poll and the hook's pass is followed by the poll's once the conversation is quiet. Pinned in `test/worker.test.ts`: 30 long turns, `request()` reflects turns 1–24 in one run row, the poll reflects 25–30 in the next.
- M7 Stage 5 (Task 8): `startWorker` returns `request(conversationId): boolean` too. It queues one pass for that conversation on the same chain (claim, `reflectConversation`, release, exactly a tick's pass for a picked id), quiet or not: the SessionEnd hook's "reflect now". It returns `false` while a requested pass for that id is still pending (queued or running) and `true` when it queued one; the pending mark clears when the pass ends, so the next request queues again. Nothing runs before the caller returns (the pass is a `.then` on the chain). A lost claim (another process holds the conversation) skips the pass silently.
- `reflectQuiet(deps): AsyncGenerator<ReflectionRun>`: `commons reflect`'s loop. Picks with the ids already seen this run as `skip`, claims (a claim lost to another process skips that id and keeps picking), reflects, releases, then yields the run.
- `reflectNow(deps, conversationId): Promise<ReflectionRun | null>`: throws `conversation <id> not found` or `conversation <id> is being reflected` (claim lost); then clears a `save` `last_failure`, ignores quiet, reflects, releases.

From `src/cli.ts` (not exported):
- `workerDeps(config, db, records): WorkerDeps`, used by `serve` and `reflect`: `ask` = `complete` with `{ model: memory.reflection_model, maxTokens: 2048, purpose: "reflection", timeoutMs: 60_000 }` on `OwnCallDeps` bound to the conversation; `saveDeps(id)` = the shared masking `MemoryStore` plus `ownCalls(config, records, id)`'s judge and `embedOf`; `save` (maintenance) the same bound to `cv_commons`; `mask` = `records.mask`; `failuresDir` = `<data_dir>/reflection-failures`; every log line to stderr as JSON.
- `ownCalls(config, store, conversationId = cv_commons)` now returns `{ own, embedOf, judge }`.
- `commons reflect`: maintenance line `promoted P  from schedule S  expired E  failed F`, then one line per conversation reflected (`<id>  turns <from>-<to>  returned N  saved S  unchanged U  failed F  ok | failure parse|save|call`), or `nothing to reflect`, then one line per parked conversation (`parked <id>  last_failure save`, by id). `commons reflect --now <id>`: the run line (or `nothing to reflect`), then the maintenance line. Exit 2 on a positional argument; 1 when memory is disabled (`memory is disabled in commons.yaml`), the reflection model's provider has no key and is not a local server (`memory.reflection_model <name>: $VAR is not set`, or `providers.<p>.key` when none is written), the database is missing (`no conversations recorded in <path>`), the id is unknown, the claim is held elsewhere, or the database stays locked; 0 otherwise, also when a run failed.
- `reflectionKeyMissing(config): string | null`: the refusal above, shared by `reflect` and `serve`. A provider with no key is allowed only when it is kind `openai` with a `url` and no `key` written in the YAML (a local server such as Ollama); an unset `$VAR` is always refused.
- `serve`: when `memory.enabled`, exits 1 with `reflectionKeyMissing`'s line before opening anything, then `startWorker(workerDeps(…))` inside the `listen` callback.

M6 stage 1b (Task 4): `maintain` passes source `maintenance` to `promoteDue`, `dropPromoted`, `expireSuperseded` and the promotion's `saveMemory`; its decisions go to `save.onDecision` (the worker's deps write them under the process's engine run). Reflection's saves are source `reflection` with the run id (`reflect.md`).

## 3. Decisions not in the plan, and why

- **The park count restarts after `reflect --now` (carried from stage 3).** `reflect.ts` now parks when the unbroken streak of `save` runs on the same `from_turn`, ending with this one, is a multiple of `PARK_AFTER` (was: the latest three all failed). Without it, un-parking only cleared `last_failure` and the next failure re-parked at once. No new column: the streak is read from `reflection_runs`.
- **A `call` failure no longer parks (closing fixes).** Spec §10.5 step 5 parks only on retryable save failures; with a pick every minute and no backoff, three minutes of provider outage parked a conversation for good. The picker now waits one quiet period after a `call` failure instead; `call` runs are left out of the save streak (they neither count nor break it). A `last_failure = 'call'` written before this change is no longer skipped.
- **`reflectNow` claims before it un-parks**, so a lost claim changes nothing (the plan says "clears a parked last_failure first"; first here means before the pass).
- **`commons reflect` releases each conversation right after its pass and keeps a skip set in memory** (closing fixes; was: every claim held to the end of the command, so in a run longer than 10 minutes the first claims went stale). A failed `save` run leaves the conversation pickable, so without the skip set it would be retried in the same command until it parks. The skip set holds every id picked this run, also lost claims and successes (a success has no turns left to reflect anyway).
- **The key error names the variable as written (`$VAR`)**, read back from the YAML text, as `serve`'s config error does; a literal empty or absent key prints `providers.<p>.key`.
- **Keyless reflection provider: `serve` and `reflect` now agree (closing fixes).** Of the two options (check in both, or document that `serve` does not check), checking in both was the smaller correct one: the check already existed in `reflect`, it moved into `reflectionKeyMissing`, and `serve` calls it. A keyless `openai` provider with a `url` is accepted in both (it was refused by `reflect` before), since a local server needs no key; anything else keyless is refused in both instead of failing every reflection call at run time.
- **`reflect` loads the config with `allowMissingKeys`**: only the reflection model's key is required; a judge without a key is silent and an embedding provider without one gives none, as in `memory add`.
- **Maintenance's own calls are recorded under `cv_commons`**: a promoted row is not a conversation's work.
- **`request()` does not un-park (M7 Stage 5).** The plan says "reflectNow-style": it ignores quiet and claims/releases as `reflectNow` does, but it leaves `last_failure = 'save'` alone and never throws. `reflect --now` un-parks because a person asked; a hook fires at every session end, and un-parking there would retry a failing save on every exit. A parked conversation's hook request still queues a pass, which reflects nothing new.

## 4. How to test

```bash
npx vitest run test/worker.test.ts test/cli.test.ts
```

Passes with `Tests  20 passed (20)` in `test/worker.test.ts` after M10 Stage 1b (one chunk test added; the CLI tests are in `test/cli.test.ts`). The full gate at 993cd3f is 711 tests over 39 files (699 before Stage 1b, 12 added); at that gate four tests failed from another session's uncommitted M7 edits in `test/server.test.ts` and `test/dashboard-api.test.ts` plus a load timeout of `check-private-material`, all passing alone or absent in a clean tree. Before Stage 1b: `Tests  50 passed (50)` (16 + 34). M7 Stage 5 (Task 8): the full gate is `Tests  699 passed (699)` over 39 files, 7 added (1 in `worker`, 6 in `server`); 692 before (at M3, when this doc was written, the full gate printed `Test Files  20 passed (20)` and `Tests  321 passed (321)`). `npm run typecheck` and `npm run check` print nothing after their headers; `node -e "import('./src/memory/worker.ts')"` prints nothing. Worker tests seed rows by SQL with a fixed clock and a scripted `ask`; a `before insert` trigger raising `database is locked` stands in for a failing save. CLI tests spawn `node src/cli.ts` asynchronously against a local `node:http` mock provider, with conversations recorded through `RecordStore` + `TurnTracker`.

## 5. Known limits

- **A write can block `serve` for up to 5 s** (carried 6a): the worker writes in the same process as the request path, and `commons reflect` or `memory add` from another process can hold the lock; `busy_timeout = 5000` waits synchronously. Fixing it needs async SQLite or WAL work.
- **A due scheduled row renders `since <date>` for up to an hour** before maintenance promotes it (carried 6c); `commons reflect` promotes at once.
- **Transcripts lose ASSISTANT lines** with `store_bodies` other than `full` (`response_json` is null); USER and TOOL lines remain.
- **An open turn is reflected as it stands**; requests of that turn that arrive after the pass are not re-read (the watermark is per turn).
- **A parked conversation waits for `commons reflect --now <id>`**; the worker never retries it. After that, it parks again after `PARK_AFTER` more save failures in a row. Plain `commons reflect` lists the parked ids; `serve` does not.
- **A long provider outage costs one failed call per conversation per quiet period**, logged each time as `reflection.call_failed`; nothing parks, and nothing stops the retries until the provider answers.
- **At most one conversation is reflected per minute while `serve` runs** (one pick per `pollMs`); after a long absence, a backlog of quiet conversations drains at that pace. `commons reflect` drains it at once.
- **A parentless scheduled row promoted late supersedes an active value saved after its `valid_from`** (maintenance runs hourly, or when `serve` was down for longer): the save reconciles by content, not by date, so the scheduled value wins over a newer one. Nothing is lost: the newer value is the superseded copy, restorable with `commons memory restore`.
- **The picker scans `requests` grouped by conversation every minute** (no index on `origin, at`); fine for one person's history, slow on a very large database.
- **`commons reflect` killed mid-pass leaves that one claim** for up to 10 minutes; the worker skips that conversation until it goes stale.
- **A lost claim inside `reflectQuiet` is not tested directly**: the pick and the claim run back to back with no await between them, so the race needs a second process writing between two statements; the CLI test covers a conversation claimed elsewhere being skipped (by the picker).
- **A save that commits but whose `dropPromoted` then fails** leaves the scheduled row; next hour's save of it is an exact repeat (`unchanged`), then it is dropped.
- **A pass costs up to four reflection calls (eight with every nudge) and reads at most four chunks** (M10 Stage 1b): a long session ends with one hook pass over its first ~48,000 characters of turns and the rest waits for the poll, one more pass per minute once quiet; a chunk boundary is by character count, so a fact and its correction can land in two passes and reach the judge as two saves (`reflect.md` §5).
- **A hook request waits behind whatever the chain holds** (M7 Stage 5): a tick's pass or maintenance already running goes first, so "now" can be a minute away under load. The pending set lives in the process; a restart forgets it, and the hook's 202 `queued` says only that the pass was accepted, not that it ran or saved anything (the Reflection page shows the run).

## 6. What the next stage needs to know

- M3's milestone end: the live smoke runs `commons reflect --now <id>` after one real Claude Code task through `serve`; the run line and `commons cost <id>` (reflection calls show as overhead in that conversation) are the evidence.
- The request-path query embedding is recorded in the conversation it served since M6 (`context.md` §5); maintenance's own calls stay under `cv_commons`.
- `reflection_runs` is append-only and never pruned; the park check reads every run of the current `from_turn`.
- M7 Stage 5: `serve` keeps the `startWorker` handle in a `let` and gives the server `worker: { request: (id) => handle?.request(id) ?? false }`; with memory off there is no handle and the hook route answers 204 before asking. The route is in `server.md` §2; the events in `evidence.md`.

**M10.5 (2026-11-15):** see [stable-base.md](stable-base.md) for this module's part of the stable base (spend guard, skip_projects, backup).
