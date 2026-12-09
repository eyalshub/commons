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
