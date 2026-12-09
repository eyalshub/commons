# benchmark

Files: `src/benchmark.ts`. Tests: `test/benchmark.test.ts`, plus `benchmark suggest` in `test/cli.test.ts`, `GET benchmark/candidates` in `test/dashboard-api.test.ts`, `candidatesModel` in `test/ui-lib.test.ts`. Spec: M10.6 §6.

## Task 14 (2026-12-09): free heuristic candidates
- `candidates(db, {from, to, tz}, top, measure)` returns `{ conversation_id, score, reasons: [{code, value}], marked, review? }[]`, best first. Ids and numbers only: no prompt text, no body read.
- Reasons: `cost_per_turn` (snapshot-priced USD), `searches` (per turn, `measure.search_tools`), `oversized` (tool results over `measure.tool_result_warn_chars`), `tool_error`, `abandoned` turns, `fallback` events, `error` rows (`request_meta.ok = 0`), `long_loop` (a turn of ≥ `LONG_LOOP_MIN` = 20 requests; a fixed number, move to `measure` if it needs tuning).
- Score = sum over reasons of value / the largest value of that reason in the range, so each reason weighs at most 1. Conversations with no reason are left out. Non-client rows and `cv_side`/`cv_commons`/`cv_dashboard` are skipped.
- `marked`: an open `benchmark` annotation on the conversation or one of its requests. `review`: the latest `benchmark.reviewed` event (written by Task 15; none exists yet).
- Reads follow the §11.2 rule: priced rows from `windowRows`, turn ids from `requests_conversation` (covered), `request_meta.ok` instead of `error_json`.
- Surfaces: `commons benchmark suggest [--range 30d] [--top 20] [--tz]`; `GET benchmark/candidates?range&tz&top`; the Candidates section on Annotations (30d, top 20). Nothing marks a case for the user.
- Not verified: ranking on the real database (Task 17).

## Task 15 (2026-12-09): paid strong-model review, on request only
- `reviewCandidates(deps, ids, model)`: one own call per conversation (purpose `benchmark.review`, `complete`, recorded, priced, under the spend guard), `REVIEW_SYSTEM` fixed. Input = `reviewInput`: masked turn texts and the tool names of each turn (never tool results), cut by `trimTranscript` to `measure.review_max_chars`. A readable verdict (`parseReview`: bare, fenced or with text around) writes one `benchmark.reviewed` event (`maintenance`, json `{conversation_id, model, problematic, kind, reason, why_benchmark}`); an unreadable answer or a failed call only counts in `failed`. `candidates()` shows the latest verdict as `review`.
- `reviewEstimate(catalog, model, inputs)`: upper bound in USD, null for a model without a price.
- CLI: `commons benchmark suggest --review [--model name] [--top 10] [--yes]`. The model is `--model` or `measure.review_model`; neither → a message (exit 2) and no call. The estimate is always printed; calls only with `--yes`.
- Dashboard: `POST benchmark/review {model?, range?, tz?, top?}` and `GET estimate?action=benchmark_review`, through `charge` (refused with 409 over the daily cap; the estimate prices each candidate at the longest input the review can send, so no body is read). Calls are recorded in `cv_dashboard`. UI: "Review candidates with a model" beside the Candidates table, with the estimate in its confirmation.
- Tests: `parseReview`, `reviewInput`/`reviewEstimate`, `reviewCandidates` with a stub `send` (verdict, garbage and a throw), CLI without `--yes` (no call), the action's 400/409/200 paths with a stub upstream.
- Not verified: a real model's answer format; the `--yes` path through the CLI process (covered at function level with a stub `send`).

## Task 16 (2026-12-09): running the set
- `commons eval --label benchmark [--models a,b] [--yes]`: every open `benchmark` mark (wont_fix = removed, skipped) is re-sent, as its rebuilt client body, through the current engine on each model (default: the request's served model; shortcut: not yet "what commons-auto would serve", add when routing is measured). Per case `eval_results.detail_json` = `{label, request_id, runs: [{model, answer, usage_input, usage_output, cache_read, cache_write, cost, ms, tool_calls, error}]}`; `passed` stays NULL (quality is M12's judge). `tool_calls` counts tool_use blocks (Anthropic) or tool_calls (OpenAI) in the answer, via `Completion.toolCalls`.
- Estimate first: `benchmarkEstimate` (calls and an upper-bound USD at each body's size and max_tokens; a case that cannot be rebuilt is skipped, as the run skips it). Without `--yes` nothing is sent. An unknown `--models` name is refused before any call.
- `commons baseline ... --benchmark <eval_run_id>` adds `benchmark: {eval_run_id, cases, cost_usd}` (summed arm costs; null when any is unknown); an unknown run is an error.
- Dashboard: no run action yet (CLI only); `runEval` is shared.
- Not verified: a real model's tool-call count and cost on live traffic (Task 17).
