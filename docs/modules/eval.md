# Module notes: eval, rebuild and preview search (M6 stages 3b and 6)

Files: `src/eval.ts`, `src/dashboard/rebuild.ts`, `previewSearch` / `contextQuery` / `withStoredBlocks` in `src/context.ts`, `commons eval` in `src/cli.ts`, schema version 3 in `src/db.ts`. Tests: `test/eval.test.ts` (3), `test/rebuild.test.ts` (3), two appended to `test/context.test.ts`, the memory_baseline and route tests in `test/dashboard-actions.test.ts`, the version-3 test in `test/runs.test.ts`; from stage 6 the §13 loop test in `test/eval.test.ts` and the estimate tests in `test/dashboard-actions.test.ts`; the page is `ui/pages/annotations.js` (`ui.md`). Plan: Tasks 14–15 of `docs/superpowers/plans/2026-10-22-m6-evidence-chat-dashboard.md`; M6 spec §9.4, §9.5, §13 (step 5 incl. `memory_baseline`). The HTTP side is `dashboard-api.md`.

## 1. What it does

`commons eval` and `POST eval` re-run each flagged case (annotation) on the current engine and keep one `eval_runs` row and one `eval_results` row per case, with what the result depends on besides the engine in `detail_json`.
`rebuildForwarded` reproduces from stored data the body a provider received (§9.5); `previewSearch` runs the request path's retrieval on any text (§9.4).
A person's verdict on a pending case (compare labels, `memory_baseline`) is recorded with `recordVerdict`; `memory_baseline` hides which answer had the memory until then.

## 2. What it exports, and who uses it

From `src/context.ts` (used by the dashboard and eval; `applyContext` itself, bytes unchanged):
- `contextQuery(mask, text, alreadyMasked?): string`: `mask(text)` (skipped with `alreadyMasked`), then head and tail 1,000 characters when longer than 2,000.
- `previewSearch(deps: ContextDeps, { text, project, alreadyMasked?, conversationId? }): Promise<MemoryHit[]>`: `searchMemories` with `deps.limit`, `withBelowFloor`, the same timeout race as `applyContext`; hits first, then up to 8 rows marked `belowFloor` (never injected). A timeout throws `{ code: "context.timeout" }`: the request path would have injected nothing.
- `withStoredBlocks(body, format, blockOf)`: step 1 of `applyContext` (each user message gets the block of its turn key), shared with the rebuild.

From `src/dashboard/rebuild.ts`:
- `rebuildForwarded(db, catalog, requestId)` (as pinned): `{ ok: true, body }` equal to the bytes `forward` sent (`JSON.stringify(body)`), or `{ ok: false, reason }`: request not found; no stored body (`store_bodies` not full); an embedding row; the catalog no longer resolves the served model, or resolves it to another provider kind than `request_meta.translated` records.
- `rebuildClientBody(db, requestId)`: the same body before `prepareBody` (client format, with its memory blocks), plus `format`, `servedModel`, `translated`, `memoryIds` (the memories of every block re-inserted: earlier turns' and the request's own; review round 1). Compare and `memory_baseline` send this, since `send` translates per target model.

From `src/eval.ts`:
- `type EvalDeps = { db, context: ContextDeps, reflect: ReflectDeps, compare: CompareDeps, runId }` (as pinned).
- `runEval(deps, { annotationIds } | { status }, source: "cli" | "dashboard")` → `{ evalRunId, cases, passed }` (as pinned). An unknown annotation id throws `annotation <id> not found` before any call. Cases run one after another; one that throws becomes `passed: null` with `reason`. Every `detail_json` has `label` and `active_memories`; an n/a case `na: true` and `reason`.

| label | how | `passed` | `detail_json` adds |
|---|---|---|---|
| `missed_memory` | `previewSearch(alreadyMasked)` on the request's stored (masked) turn text, the conversation's project | 1 when `ref_id` is injected, else 0 | `ref_id`, `embedder`, `injected` |
| `wrong_memory_injected` | same | 1 when `ref_id` is not injected | same |
| `memory_wrong`, `memory_should_not_exist` | the memory's first save decision with a `reflection_run_id`; `dryRun` over that run's `from_turn..to_turn`; the run's conversation's judge on each returned item vs the flagged memory (the deleted row's last audit value if it was deleted) | 0 when any verdict is `same`; null when the judge was silent on any (never a pass) or the reply did not parse; else 1 | `memory_id`, `reflection_run_id`, `from_turn`, `to_turn`, `items`, `verdicts` |
| `memory_baseline` | `rebuildClientBody` (with memory) and the stored `request_json` (without), each sent once on the served model with `send` (purpose `eval`), in a random order | null until a verdict | `model`, `memory_ids`, `order` (`["with","without"]` or reversed), `a` / `b` (`answer`, `error`), `with_memory` / `without_memory` (`request_id` of the arm's row, `usage_input`, `usage_output`, `cache_read`, `cache_write`, `cost`, `ms`, `error`) |
| `bad_answer`, `wrong_model`, `too_expensive`, `slow` | `runCompare` on `rebuildClientBody`'s body across the models of the flag's `compare_group` (else the served model) | null until a verdict | `models`, `compare_group`, `lines` |
| `good_example`, `other`, a request label on another target | none | null | `na`, `reason` |

- `recordVerdict(db, evalRunId, annotationId, { passed?, verdict?, note? })`: `memory_baseline` takes `verdict` `a` | `b` | `same` and maps it through the stored order (A better and A was with-memory → 1; B better and B was with-memory → 1; the other arm → 0; `same` → null); any other label takes `passed` 1 | 0 | null. Writes `verdict`, `note`, `judged_at` into the detail, recounts `eval_runs.passed`. A missing result throws `… not found`; a wrong kind of verdict a `RangeError` (the API's 400).
- `dryRun(reflectDeps, conversationId, { fromTurn?, toTurn? })`: the transcript of those turns (default: the unreflected ones), the reflection call and its one nudge retry, as a run does; `{ conversation_id, from_turn, to_turn, turns, parse_ok, items, invalid }`. Saves nothing, writes no `reflection_runs` row; its own-call row has no `reflection_run_id`. Used by `POST reflection/dry-run`.
- `requestOf(db, annotation)`: the request a request or turn annotation points at (a turn's starting request).
- `exportAnnotations(db, { status?, label? })` (as pinned; moved here from `queries.ts`): one JSON line per annotation: `annotation`, `target { kind, id }`, `label`, `ref_id`, `note`, `request` (`delta` masked, `meta`, `context_items` with scores; null for other targets) and `rebuild { request_id, conversation_id, seq, endpoint, served_model }`. Reads the delta, never the bodies.
- `COMPARE_LABELS`.

`commons eval (--status open|resolved|wont_fix | --ids a,b) [--config path]`: prints `eval <id>: <cases> cases, <passed> passed`, then `<annotation>  <label>  passed|failed|pending|inconclusive|n/a  [reason]`; exit 2 without exactly one selector, 1 on an unknown id or a missing database. Its own calls are those of `commons reflect` and `commons compare` (no spend cap: the cap is the dashboard's, §10.7).

## 3. Decisions not in the plan, and why

- **The rebuild counts a request's own block by its context status**, not only by `created_at ≤ at`: `at` is the request's arrival and its retrieval stores the block afterwards, so the turn-opening request's own block always has a later `created_at`. A block counts when stored by `at`, or when it is the newest message's and the request's `delta_json.context.status` is `ok` or `cached`. A timed-out turn whose block a later request stored (a retry) is rebuilt without it, its later requests with it (the test replays that).
- **Blocks are re-inserted only where `applyContext` ran** (`delta_json.context` present): memory off, side calls and own calls get none.
- **`rebuildClientBody` is a second export:** compare and `memory_baseline` need the body in the client's format with its blocks (`send` translates per target model and drops `stream`); `rebuildForwarded` is that plus `prepareBody`.
- **Compare labels use the flag's compare group's models**, else the served model: `POST eval` has no model list. The dashboard's `POST compare` with `annotation_id` sets the group first.
- **`missed_memory` / `wrong_memory_injected` need `ref_id`** (n/a without); `wrong_memory_injected` does not fall back to "every memory injected then".
- **The memory_wrong judge is the run's conversation's** (`reflect.saveDeps(conversationId, "")`, no run id): its calls are recorded in that conversation, as a run's are.
- **Eval preview embeddings are not attributed to the request's conversation**: `previewSearch` is called without `conversationId`, so the embedding row lands in the context deps' own conversation (`cv_dashboard` from the dashboard, `cv_commons` from the CLI), counted as overhead there.
- **`memory_baseline` arms run one after the other in A, B order** (not in parallel), so a provider-side cache warmed by A can help B; the order is random, so neither arm is favoured on average.
- **Schema version 3** (the annotation label rebuild) is in `db.ts` with the other migrations (`evidence.md` §2); `memory_baseline_win_rate` now joins `annotations.label` (`metrics.md` §3).

Stage 6:
- **Review round 1:** run and dry-run estimates no longer build the transcript (it reads `response_json`); they take the longest one reflection keeps, and the SQL-capture test covers them. The page refuses an estimate whose encoded `body` passes 14,000 characters (`ESTIMATE_URL_MAX`), since Node answers a longer URL with a bare 431 before the server's 4,096-character cap can (that cap's JSON 400 holds for short encodings, ASCII up to 4,096).
- **The eval estimate sizes bodies in SQL** (stage 5 carry, `fix: estimate reads off the body columns`): `GET estimate` for compare and eval no longer calls `rebuildClientBody` or parses `request_json` on the main thread; it reads `octet_length(request_json)` (from the record header), `json_extract(request_json, '$.max_tokens')` and the sum of the conversation's stored blocks. A memory_baseline case is priced as the forwarded body (with blocks) and the client body; a compare label as the forwarded body per model. `POST compare` rebuilds the forwarded body itself after the charge. Pinned by a test that captures every SQL text of those estimates.
- **The §13 loop test turns "add the memory" into moving it out of `_unassigned`**: a flag's `ref_id` must name a memory that exists, so the missed memory exists from the start in `_unassigned` (where reflection leaves a memory it cannot place, invisible to the request path); the fix is the Inbox triage of §13 step 2 (`POST memories/:id/move` to global). The second eval runs as `commons eval` would under a newer engine run (`0.2.0-next`), so the two runs carry two versions; keyword search only, no model call.

## 4. How to test

```bash
npx vitest run test/eval.test.ts test/rebuild.test.ts test/dashboard-actions.test.ts test/context.test.ts
```

Prints `Tests  34 passed (34)` (stage 3b; stage 6 adds the loop test to `eval.test.ts` and two estimate tests to `dashboard-actions.test.ts`). The rebuild tests replay the claude-code fixture through the real server with memory on (native, with a turn that times out and is retried, and translated) and compare each rebuilt body with the bytes the mock upstream received. `eval.test.ts` runs every label against a replayed conversation with canned reflection and judge replies, then spawns `commons eval`. `npm test` for the whole suite.

## 5. Known limits

- **Rebuild is equal modulo masking and catalog edits:** `request_json` is masked (a secret in the original shows masked), and a model since moved to another provider or removed from the catalog cannot be rebuilt (the reason says so). An OpenRouter `usage.include` edit depends on the provider URL today, not then.
- **`memory_wrong` dry runs read the transcript as reflection does: a tool named in `memory.withheld_tools` has its result replaced by `[result withheld: web content]`** (M7 Task 3; `dryRun` passes `deps.withheldTools` to `buildTranscript`), so a memory planted from a web page through a listed tool cannot come back from the dry run; one planted through a tool under another name (an MCP web tool, for example) still can, and the fix is the config list, not the judge.
- **A dry run is a real reflection call** with today's prompt and model: a changed reflection model changes the result as much as a changed engine; `detail_json` does not record the model (the `eval_runs.run_id` engine run does).
- **`active_memories` is the count at eval time**, not at the flagged request's time; preview search runs on today's memories by design.
- **Inconclusive is `passed: null`**, the same value as pending; `detail.reason` (and `na`) tells them apart, and `commons eval` prints which.
- **The estimate counts bytes, not characters**, and every stored block of the conversation for a forwarded body: an upper bound that reads high on non-ASCII bodies and long conversations. `run` and `dry_run` are priced at the longest transcript reflection keeps (12,000 characters plus the prompt, both attempts), not by building it (review round 1: `buildTranscript` reads `response_json`), so a short conversation reads high.
- **No per-case spend check:** the dashboard estimates the whole eval up front (`dashboard-api.md` §3); the CLI is not capped.

## 6. What the next stage needs to know

- **Stage 6 (Annotations & eval page):** `GET eval/runs/:id` returns each result's `detail`; a `memory_baseline` case without a verdict shows only `{ label, model, a, b }` (the arm, order, usage and memory ids are hidden); after `POST eval/results/:eval_run_id/:annotation_id` with `{ verdict: "a" | "b" | "same", note? }` the whole detail shows. Other pending cases take `{ passed: 1 | 0 | null, note? }`. n/a cases carry `na: true` and `reason`.
- The Inbox's baseline sample (`inbox.baseline_sample`) gives request ids to flag with `memory_baseline`; `POST eval { annotation_ids }` runs them.
- **The arms' own rows are blind too** (review round 1): until the verdict, `GET conversations/:id`, `requests/:id` (and `?full=1`) show those two rows with no body, usage, cost or duration and `hidden` set (`queries.ts` `blindArms`, `BLIND_ARM`); `requests/:id/forwarded` is 409 with that reason.
- Export lines keep `request` as stage 3a shaped it and add `target`, `label`, `ref_id`, `note`, `rebuild`.
- Stage 6: the Annotations page shows each eval run's cases in a matrix per engine version (latest 8 runs) and takes verdicts on the run's page; a memory_baseline case stays blind there until A better / B better / Same.
