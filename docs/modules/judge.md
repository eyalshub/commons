# Module notes: judge

**This is the routing outcome judge** (`commons judge`, routing ladder spec §6.5), **not `memory.judge_model`** (the memory save judge in `src/memory/save.ts`, which compares two memory notes). Files: `src/judge.ts`, the `judge` command in `src/cli.ts`. Tests: `test/judge.test.ts`. Plan: Task 7 of `docs/superpowers/plans/2026-11-18-routing-ladder.md`.

## 1. What it does

Re-grades a random sample of ladder conversations (a decision with a `rung`, at least one reflection outcome, no judge outcome yet) with a strong model the user names, one call per conversation.
Each graded conversation gets one `route_outcomes` row with `source 'judge'` and `cost_usd`; reflection rows are never touched.
Reports how often the judge agrees with the latest reflection row on `task` and on `label_ok`, and stops before a call that would pass the budget.

## 2. What it exports, and who uses it

- `JUDGE_SYSTEM: string`: the fixed rubric (the user's wording), identical on every call so provider caching applies.
- `trimTranscript(turns: string[], maxChars: number): string`: the first person message (up to the first `ASSISTANT:` / `TOOL` line) and the last answer (from the last `ASSISTANT:` line) whole, the middle cut to `maxChars` (head + `…` line + tail, the two joining newlines counted). A transcript within `maxChars` is returned as it is.
- `JudgeOpts = { samplePct; since; model; maxUsd }`, `JudgeDeps = { db; catalog; config; own: OwnCallDeps; random?; send? }`, `JudgeResult = { graded; costUsd; agreeTask; agreeLabel; stoppedAtBudget }`.
- `runJudge(deps, opts): Promise<JudgeResult>`. Used by `commons judge` in `cli.ts`.
- Per call: `complete(own, { model, system: JUDGE_SYSTEM, user, maxTokens: 150, purpose: "route_judge", timeoutMs: 60_000 })`. `user` = the routing sentence (the first line of `OUTCOME_BLOCK(family, rung, score)`, so reflection and the judge see the same words), a blank line, then `trimTranscript` of the conversation's turns (each turn from `buildTranscript`, so masked columns only and `memory.withheld_tools` withheld) at `routing.judge_max_chars`. The reply is read with `parseOutcome` (`src/memory/reflect.ts`).
- Row: `decision_id` = the latest decision (a ladder one), `model_graded` = the `served_model` of the conversation's last client request, `grader_model` = `--model`, `cost_usd` = the call's cost, `at` = now.
- CLI: `commons judge --model <name> [--sample 20%] [--since 7d] [--max-usd 0.50]`; prints `graded`, `cost_usd`, `agree_task`, `agree_label_ok`, `stopped_at_budget` as `key: value` lines.

## 3. Decisions not in the plan, and why

- `JudgeDeps.send` (default `complete`): the tests' fake, so no test makes a network call.
- The sample is `ceil(n × pct / 100)` candidates after a Fisher-Yates shuffle with `random`, then graded in conversation-id order (stable output).
- Every call, the first included, is priced before it is sent (Fix round 1) and made only while `costUsd + max(estimate, last call's cost) ≤ maxUsd`. `--max-usd 0` makes no call.
- The cost is the provider's reported cost, else the recorded row priced by `priceRequests`. A call whose cost is still unknown stops the run after it (`stopped_at_budget: true`), because the budget can no longer be kept.
- A reply with no readable outcome costs money and writes no row; the conversation stays a candidate for the next run.
- The CLI checks the model's provider key before opening the database, as `reflect` does.

## 4. How to test

`npx vitest run test/judge.test.ts` (and `npm test` for the whole suite): a sample with agreement (4 conversations, agreeTask 0.5), the budget stop (0.02 per call, max 0.05 → 2 graded), a ladder model or an uncatalogued one refused before any call, already-judged conversations skipped, a first call estimated over the budget never sent, a model without a price refused, a pasted-document chat kept within `judge_max_chars`, and `trimTranscript` within `maxChars`. `test/cli.test.ts` still passes (the usage text gained one line).

## 5. Known limits

- The calls are recorded on `cv_commons`; their purpose `"route_judge"` keeps their spend apart from the memory save judge (`"judge"`) wherever spend is grouped by purpose.
- The transcript goes to the judge unfenced (the user's format: routing line, blank line, transcript); an instruction inside it is only data by the rubric's wording.
- The first turn and the last answer are kept whole even when long (each turn is already cut to 12,003 characters by `buildTranscript`), so one call can reach about 30,000 characters.
- A failed call (a timeout, a 401) throws and ends the run; the rows written before it stay.
- `--since` is days only (`7d`).

## 6. What the next stage needs to know

- Task 8's ladder table reads `judgeSuccess` from these rows, and grader agreement compares them with the latest reflection row per conversation.
- `runJudge` never overwrites: a conversation with a judge row is never a candidate again.

## Fix round 1 (2026-11-19): hard budget, capped user text

- Every call is priced **before** it is sent: `(ceil((JUDGE_SYSTEM + user chars) / 2) × price.in + 150 × price.out) / 1e6` from `catalog.price(--model)` (2 characters a token is on the safe side, Hebrew included), never below the last call's actual cost. The run stops when `costUsd + that > --max-usd`, so the first call is checked too. A `--model` with no known `in` and `out` price is refused before any call.
- `trimTranscript` now keeps the whole text within `maxChars`: the first person message and the last answer stay whole when they fit, else each keeps at least a third of the room (head + `…` + tail), and the middle takes what is left. `runJudge` passes `judge_max_chars` minus the routing line, so the whole user text stays within `judge_max_chars`.
- Tests (`test/judge.test.ts`): a first call estimated over the budget is never sent; a model without a price is refused; a pasted-document chat stays within `judge_max_chars`; `trimTranscript` stays within `maxChars`.
