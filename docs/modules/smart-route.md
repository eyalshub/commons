# Module notes: smart-route

Files: `src/smart-route.ts` (the state machine), `src/classify.ts` (classifier prompt, answer parsing, route text), `src/route-rules.ts` (free rules, tier order, correction phrases); changes in `src/server.ts` (step 3, the fallback tier), `src/router.ts` (`recordDecision`, `latestDecision`), `src/db.ts` (schema 5), `src/llm.ts` (`complete` purpose `route`, returns `requestId`), `src/config.ts` (`RoutingConfig`), `src/events.ts` (`"route"`), `test/helpers/mock-upstream.ts` (`reply`). Fixtures: `fixtures/route-cases.json` (31 cases), `fixtures/route-signals.json` (20 + 20). Tests: `test/route-rules.test.ts` (3), `test/smart-route.test.ts` (13), schema 5 in `test/record.test.ts` and `test/runs.test.ts`. Spec `docs/superpowers/specs/2026-11-15-cost-router-design.md` §5, §6.1, §6.4, §7a, Amendment A §10.1–§10.2; plan Tasks 1–6.

## 1. What it does

A `commons-auto` request from a `mode: chat` profile, with `routing.smart: true`, is routed by one state machine per conversation:

```
UNBOUND ──first message──▶ BOUND(tier)          cap ? fast : classifier (fast below min_confidence → balanced) ?? rules
BOUND ──new person turn──▶ UPGRADED(tier')      once, only upward: signal (regenerate / correction) → next tier, else rules when stronger
UPGRADED ────────────────▶ UPGRADED             never moved again by the router
BOUND / UPGRADED ──24 h idle or model gone──▶ UNBOUND
```

The bound model is the first catalog model of the tier for the client's format. Every bind or upgrade is one `route_decisions` row (tier, model, decided by, reason, confidence), written in the same transaction as the compare-and-set bind. Side calls (title, tags, follow-ups) follow a live binding and never classify or bind. Agent mode, named models and `routing.smart: false` take today's `route()`. Any throw logs `route.smart_failed` and `route()` serves (fail open).

## 2. What it exports, and who uses it

- `route-rules.ts`: `RouteTier`; `rulesTier(text, hasDocument)` → `{ tier, reason: "rule:<name>" }` (document / over 2,000 chars / deep keyword → deep; code fence / stack trace / code keyword → code; under 120 chars → fast; empty or else → balanced); `stronger(a, b)` (fast < balanced < code = deep); `nextStronger(t)` (fast → balanced → deep, top → undefined); `correctionOf(text)` (the matched phrase, whole words, text under 200 chars).
- `classify.ts`: `CLASSIFIER_SYSTEM`; `parseTier(text)` → `{ tier, confidence | null, reason }` or null; `routeText(body)` → newest person text and `hasDocument` (`<source`, `<context>`, `[document]`, `<file`, or a `document`/`file` part); `classify(own, routing, text)` → one `complete()` with purpose `route` (recorded in the routed conversation), null on timeout, error or bad answer.
- `smart-route.ts`: `smartOn(config, chat, model)`, `smartRoute(deps, req)` → `Routed & { tier? }`, `SmartState` (`lastText` per conversation, `capDay`).
- `router.ts`: `RouteDecision`, `recordDecision(db, d)`, `latestDecision(db, conversationId)`.
- `server.ts`: step 3 calls `smartRoute` when `smartOn`; the fallback tier is the decided tier (`smartTier ?? aliasPick`, §7a.5). `ServerDeps.smart?: SmartState`.
- Events: `route.signal` (kind `route`, `{ kind: regenerate|correction, bound_tier, upgraded }`, every signal even after the upgrade), `route.cap_reached` (kind `route`, once per local day per process); logs `route.classifier_failed`, `route.smart_failed`.

## 3. Decisions not in the plan, and why

- **Task 0 dropped.** The live database (2026-11-17, read-only) has no `<user_query>` template: Open WebUI now searches through native tools inside the main request, so web-search turns are ordinary `user_text` requests and §7a.2 has nothing to extract. `### Task:` requests are only title/tags/follow-ups and stay side calls.
- **Smart is off unless `routing.smart === true`.** `loadConfig` defaults it to true; hand-built configs (tests) keep today's routing, so no existing test changed behaviour.
- **Short threshold 120, not 200**: a 168-char Hebrew request for detail is `balanced` in the fixture.
- **Regenerate** = the same newest person text as this conversation's previous person turn, kept in memory per process (`SmartState.lastText`). Tool-loop requests (`tool_results`) are not person turns and never signal.
- **Amendment A landed with the build** (user approved in chat 2026-11-17): confidence column, `signal` decider, signal events. The regret metric is Stage 3.
- **Bind and decision in one transaction** (`commit`), so a failed insert leaves no binding without its decision.

## 4. How to test

`npx vitest run test/route-rules.test.ts test/smart-route.test.ts`. The mock upstream's `reply(body)` answers the classifier (system prompt = `CLASSIFIER_SYSTEM`) by the user text prefix: `DEEP`, `CODE`, `SHY` (fast at 0.4), `SLOW` (past the timeout), else fast 0.9.

## 5. Known limits

- One model per chat: sub-tasks inside a chat (tool steps vs the final answer) are not split, on purpose (the prompt cache; user decision 2026-11-17).
- A restart forgets `lastText`, so one regenerate right after a restart is not a signal; `capDay` likewise allows one more `route.cap_reached`.
- `hasDocument` markers are guessed from Open WebUI's prompts; no file chat was captured.
- No parallel-first-request test: the compare-and-set plus the transaction cover it by construction (the loser reads the winner's decision).

## 6. What the next stage needs to know

Stage 3 reads `route_decisions` (first decision per conversation = start of counted rows), `requests` with purpose `route` (overhead), and `route.signal` events (regret). The baseline price must enter the run snapshot at serve start (§7a.1).

## Stage 3: savings and regret (Tasks 7–8)

- `src/dashboard/routing.ts`: `baselineModel(config, catalog)` (`routing.baseline`, else the openai-format resolve of `commons-auto`); `snapshotRoutingPrices(db, runId, config, catalog)` writes the baseline's and the classifier's prices into the run snapshot at serve start (`src/cli.ts`; false → event `route.baseline_unpriced`, kind `route`); `routeSavings(db, window, baseline)` → `{ baseline, baseline_usd, actual_usd, overhead_usd, saved_usd, saved_pct, reason?, days[], tiers, deciders, classifier_failures, regret: { by_tier, by_decider } }`. Counted rows: client rows of conversations with a decision from their first decision on; overhead = purpose `route` rows there; the baseline prices the same usage at its snapshot price with the provider-reported cost ignored. Regret per first tier / first decider = chats with a later `upgrade`/`signal` decision or a `route.signal` event; `pct` null under `REGRET_MIN` (5).
- API: `GET /cost` gains `routing` (above plus `cap: { cap_usd, spent_today_usd, over }`); `GET /conversations/:id` gains `route_decisions` (at, tier, model, decided_by, reason, confidence). No message text in either.
- UI: `ui/pages/cost.js` `routingView` (facts: saved, baseline, actual, classifier overhead, regret, classifier failures; a tier table; deciders line; a cap warning). The conversation page does not render decisions yet (API only).
- Tests: `test/route-savings.test.ts` (3: exact arithmetic, unpriced baseline → n/a, regret with the n/a threshold).
- Limits: rows after a `route.smart_failed` are not excluded (§7a.6); no daily baseline-vs-actual chart (the data is in `days`); savings read n/a until `serve` restarts with this build (the snapshot is written at start).

## Exploration and per-model data (2026-11-17, user request)

- `routing.explore` (default 0.2 in `loadConfig`, [0, 1]; unset in a hand-built config = 0): on a new binding, with that probability the chat binds another model of the decided tier for the client's format, chosen at random among models with a known price whose `in + out` is at most `routing.explore_max_ratio` (default 5) times the tier's first model (a free first model counts as $0.01, so cheap peers still qualify); the decision's reason gains the prefix `explore; `. Upgrades always take the target tier's first model. `SmartDeps.random` pins the draw in tests.
- `routeSavings` adds `regret.by_model` (by the chat's first decided model) and `models[]` (`model, tier, conversations, explored, actual_usd`); the Cost page shows them as the "First model" table.
- Why: before this, only the first model of each tier ever served, so no data existed on the others. Explicit ratings (Open WebUI thumbs) are not read yet: they stay in Open WebUI's database.
- Tests: two in `test/smart-route.test.ts` (explore 1 skips a model over the 5x ratio; explore 0 keeps the first), `by_model` and `models` in `test/route-savings.test.ts`.

- **Classifier timeout 6000 ms (2026-11-17, live):** the first live chat after the restart timed out at the planned 2000 ms (deepseek-v4-flash via OpenRouter took 22 s); history of short calls on that model: p50 2.3 s, p90 4.9 s. Default raised to 6000; only a chat's first message waits.

- **Client retries are not regenerates (2026-11-17, live):** a promptfoo retry after its own timeout resent the same text while the first answer was still running and was read as a regenerate. `answered()` now requires the conversation's latest client row to have finished without error before the new request; and `commit` re-reads the binding under the write lock, so two parallel first requests that pick the same model leave one decision row (the second used to record a duplicate).

## Routing ladder, Task 4: the ladder classifier (2026-11-18)

- `classify.ts`: `LADDER_SYSTEM` (the plan's Task 4 text, verbatim; English, general to any user), `LADDER_PROMPT_VERSION` (first 8 hex of its sha256, today `0cd38e39`; a test pins the literal, so any wording edit is a deliberate new version), `type Laddered = { family, score: 1–5, confidence | null, reason }`, `parseLadder(text)` and `classifyLadder(own, routing, text)`. `CLASSIFIER_SYSTEM`, `parseTier` and `classify` are unchanged for M11; `classify` and `classifyLadder` share one private `ask` (same model `routing.classifier`, same 100 max tokens, timeout and char limit, purpose `route`, never throws), and both parsers share the JSON-object extraction.
- `parseLadder` returns null for M11's `{"tier": …}` shape, an unknown family, or a complexity that is not an integer in 1–5 (Review Focus 2: the caller then uses the rules). Confidence out of [0, 1] or missing is `null`, as in `parseTier`.
- `route-rules.ts`: `ladderOfTier(t)`: fast → chat/1, balanced → chat/2, code → code/2, deep → deep/3 (§5.3 rules fallback and §5.4 rules upgrade).
- Tests: `test/smart-route.test.ts` (parseLadder cases, the pinned version, classifyLadder → null on a failing call: the fake is a `catalog.resolve` that throws, since `complete` has no injectable send), `test/route-rules.test.ts` (the four mappings).
- Limits: nothing calls `classifyLadder` yet (Task 5). 100 output tokens fit the answer shape; a model that writes a long reason first could be cut and read as unreadable (rules decide).
