# Module notes: smart-route

Contents: §1–6 the M11 base (tiers, classifier, rules). Then, in order of date: Stage 3 savings and regret · Exploration and per-model data (2026-11-17) · Ladder Task 4, the classifier (2026-11-18) · Ladder Task 5, the decision and the upgrade · Jev router Stage 1 (Tasks 1–3) · Jev router Stage 2 (Tasks 4–5) · Jev router, Tasks 1–7 (the merged state; read this one first for Jev) · Step-aware tool routing (2026-12-02). The three Jev sections overlap: the last one is the whole feature in one place, the first two hold the per-task detail.

Files: `src/smart-route.ts` (the state machine), `src/classify.ts` (classifier prompt, answer parsing, route text), `src/route-rules.ts` (free rules, tier order, correction phrases), `src/jev.ts` (the Jev router: questions, state, call, policy), `test/helpers/mock-jev.ts` (a fake Jev for tests), `scripts/route-eval.ts` (the Jev replay script); changes in `src/server.ts` (step 3, the fallback tier), `src/router.ts` (`recordDecision`, `latestDecision`), `src/db.ts` (schema 5), `src/llm.ts` (`complete` purpose `route`, returns `requestId`), `src/config.ts` (`RoutingConfig`), `src/events.ts` (`"route"`), `test/helpers/mock-upstream.ts` (`reply`). Fixtures: `fixtures/route-cases.json` (31 cases), `fixtures/route-signals.json` (20 + 20). Tests: `test/route-rules.test.ts` (3), `test/smart-route.test.ts` (13), schema 5 in `test/record.test.ts` and `test/runs.test.ts`. Spec `docs/superpowers/specs/2026-11-15-cost-router-design.md` §5, §6.1, §6.4, §7a, Amendment A §10.1–§10.2; plan Tasks 1–6.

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
- API: `GET /cost` gains `routing` (above plus `cap: { cap_usd, spent_today_usd, over }`); `GET /conversations/:id` gains `route_decisions` (at, tier, model, decided_by, reason, confidence, family, rung); the Conversation page shows them as a "Routing decisions" table when there are any (2026-12-09). No message text in either.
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

- `classify.ts`: `LADDER_SYSTEM` (the plan's Task 4 text, verbatim; English, general to any user), `LADDER_PROMPT_VERSION` (first 8 hex of its sha256, today `9e7c4668` (2026-12-02: both prompts end with "Output ONLY the raw JSON object… no markdown fences, explanations or `<think>` tags"); a test pins the literal, so any wording edit is a deliberate new version), `type Laddered = { family, score: 1–5, confidence | null, reason }`, `parseLadder(text)` and `classifyLadder(own, routing, text)`. `CLASSIFIER_SYSTEM`, `parseTier` and `classify` are unchanged for M11; `classify` and `classifyLadder` share one private `ask` (same model `routing.classifier`, same 300 max tokens (was 100 until 2026-12-02), timeout and char limit, purpose `route`, never throws), and both parsers share the JSON-object extraction.
- `parseLadder` returns null for M11's `{"tier": …}` shape, an unknown family, or a complexity that is not an integer in 1–5 (Review Focus 2: the caller then uses the rules). Confidence out of [0, 1] or missing is `null`, as in `parseTier`.
- `route-rules.ts`: `ladderOfTier(t)`: fast → chat/1, balanced → chat/2, code → code/2, deep → deep/3 (§5.3 rules fallback and §5.4 rules upgrade).
- Tests: `test/smart-route.test.ts` (parseLadder cases, the pinned version, classifyLadder → null on a failing call: the fake is a `catalog.resolve` that throws, since `complete` has no injectable send), `test/route-rules.test.ts` (the four mappings).
- Limits: nothing calls `classifyLadder` yet (Task 5). 100 output tokens fit the answer shape; a model that writes a long reason first could be cut and read as unreadable (rules decide).

## Routing ladder, Task 5: the ladder decision and the one-rung upgrade (2026-11-18)

- `smart-route.ts` exports `rungOf(family, score, confidence, min): Rung` (1–2 → 1, 3–4 → 2, 5 → 3 for every family; until 2026-11-29 deep was always 3, which sent a complexity-4 "compare two methods" chat to the expensive pool; +1 capped at 3 when confidence is null or below `min`) and `ladderPool(catalog, family, rung, format): { pool, rung, stepped }` (the first non-empty rung from `rung` up to 3 via `catalog.onRung`, else an empty pool). `SmartRouted` gains `rung?` and `family?`.
- `decide` has one `if (routing.ladder)` branch, placed after the regenerate bookkeeping (so the ladder sees the same repeat signal), calling the private `decideLadder(deps, req, row, live, turn)`. It returns undefined for a live binding whose latest decision has no `rung` (an M11 or alias-pick binding), and the M11 path then runs unchanged. With the ladder off nothing else changed: every M11 test passes untouched.
- First message: cap → chat/1, `decidedBy cap`, `score` null, no classifier call (the `route.cap_reached` event as in M11). Else `classifyLadder`; an answer gives `rungOf(...)`, `decidedBy model`, the reason prefixed `low confidence (…)` only when confidence actually raised the rung (`rungOf` with the confidence > `rungOf` with confidence 1; not for deep or a score already at rung 3, fix round 1, 2026-11-19, so the Routing page's classifier "stepped by confidence" share counts real steps; test "ladder: the low-confidence reason only when the bump raised the rung"), `classifier_model` = `routing.classifier`, `classifier_prompt` = `LADDER_PROMPT_VERSION`. No answer → `route.classifier_failed` and `ladderOfTier(rulesTier(...))`, `decidedBy rules`. Then `ladderPool`; empty → `today()` (route()'s alias pick) and no row. Pick `pool[floor(draw * n)]` with `draw = deps.random ?? Math.random`; `pick` = stepped_up / only / random. `tier` = nearest legacy (rung 1 fast; rung 2 code for family code, else balanced; rung 3 deep). Bind and row through the same `commit`.
- Later messages (live ladder binding): no new person text → stays. Already upgraded → stays (the signal is still an event). A signal → (family, rung + 1) unless at rung 3; no signal → the rules' (family, rung) when its rung is higher. The target pool steps up like a first message; no model at or above → stays. Over the cap → stays. An upgrade row has `score` null and no classifier fields. `route.signal` keeps M11's shape (`bound_tier` is the legacy tier).
- Decisions not in the plan: `decideLadder` takes a fifth argument (`turn`: the new person text, whether it repeats the previous one, the cap check) so the hash bookkeeping and the cap query are shared with M11 instead of repeated. The signal expression and the cap event are written again inside `decideLadder` rather than refactored out of the M11 path, to keep that path byte for byte.
- Tests (`test/smart-route.test.ts`): `rungOf` table; score 1 random in chat/1; empty rung steps up; low confidence adds a rung; deep always 3; classifier null → rules → all code rungs empty → M11 pick, no row; anthropic-only ladder for an openai client → M11, no row (Review Focus 1); correction one rung up, then stays; cap → chat/1 with no classifier call; rules upgrade only upward (chat/1 → code/2; chat/3 stays on "hi"); no model above → stays with `upgraded: false`; ladder off → M11 row with NULL ladder columns. The server passes no `deps.random`, so these end-to-end tests pin the draw with `vi.spyOn(Math, "random")`, the fallback `decideLadder` reads at call time.
- Limits: the random pick ignores price and health; a model on cooldown is still picked (the M7 fallback then tries another of its legacy tier, not of its rung). `deps.random` is not wired from `server.ts`. Turning the ladder on mid-conversation leaves M11-bound chats on M11 until their binding expires.

## Jev router, Stage 1 (Tasks 1–3, 2026-11-26)

Spec `docs/superpowers/specs/2026-11-26-jev-router-design.md` §3, §4, §7, §8; plan `docs/superpowers/plans/2026-11-26-jev-router.md` Tasks 1–3. When Stage 1 was written, nothing called Jev yet; superseded by Stage 2, which wires it into `decideLadder`.

### 1. What it does

`routing.jev` configures TypeSafe's Jev as the ladder's future first classifier. `src/jev.ts` builds the questions and the state, makes one never-throwing call, reads the answer and turns it into a rung. Schema 8 stores every judgment in `route_judgments` and adds four nullable decision columns.

### 2. What it exports, and who uses it

- `config.ts`: `type JevConfig`, `RoutingConfig.jev?: JevConfig` (only `key` required; spec §4 defaults). `profiles.ts` `ownSecrets` adds `routing.jev.key`.
- `jev.ts`: `JevState`, `JevAnswer` (`score` 1–5, `p[0..4]` = levels 1–5, `newTask` null on a first message), `JevResult` (`{ ok: true, answer } | { ok: false, error: "jev.timeout" | "jev.unreachable" | "jev.unreadable" | "jev.http_<status>" }`, plus `ms`); `jevQuestions(first)`; `JEV_PROMPT_VERSION` (today `598b3245`, pinned in `test/jev.test.ts`); `jevState(body, cfg, first)`; `jevJudge(cfg, state, first, fetchImpl = fetch)`; `parseJev(json, first, pricePerMtok)`; `jevRung(answer, cfg)` → `{ rung, why: "strong" | "small" | "small, unsure" | "middle" }`.
- `classify.ts`: `DOC` also matches `<attached_files` (Open WebUI's file marker), so `routeText(...).hasDocument` and Jev's `has_attached_document` see attached files.
- `router.ts`: `RouteDecision` gains `judgmentId?`, `provisional?`, `weighting?: "uniform" | "price"`, `borrowed?`; `type Acted`; `type Judgment`; `recordJudgment(db, j)` → `rj_<16 hex>`; `setJudgmentActed(db, id, acted)`.
- `db.ts`: `MIGRATION_JEV` (`route_judgments` + indexes `route_judgments_conv (conversation_id, at)` and `route_judgments_at (at)`; `route_decisions.judgment_id`, `provisional`, `weighting` with a check, `borrowed`), `SCHEMA_VERSION` 7.

### 3. Decisions not in the plan, and why

- **The five complexity levels** are `LADDER_SYSTEM`'s five level lines, verbatim without the `N: ` prefix. The spec names them (tiny / small / solid cheap / best of the cheap / only a strong, expensive model) but gives no text, and these are the lines it summarises.
- **Noul criteria:** only `opener` has `criteria` (`true`/`false` from the spec table's answers column). `cheap_fails` and `new_task` have instructions only, since the spec gives them no answer text. The spec's markdown emphasis (`*about*`) is dropped from the family text.
- **Request and response field names** come from TypeSafe's live API docs (2026-11-26): `questions` is an object keyed by id; choice `criteria` is an object keyed by option, score `criteria` an array low to high, noul `criteria` `{ true, false }`; the response score is 0-based and fractional.
- **`jevJudge` error mapping:** a timeout while reading the body is `jev.timeout`; a 2xx body that is not JSON is `jev.unreadable`. A non-2xx body is never read.
- **Migration named `MIGRATION_JEV`**, not `MIGRATION_7`: renumbering at merge is its position in `MIGRATIONS` plus `SCHEMA_VERSION`.
- **`latestDecision` adds the four new fields only when not null**, so M11 and older ladder rows read back exactly as before.
- **`ownSecrets` reads `config.routing?.jev`**: some hand-built test configs have no `routing`.
- **`commons.example.yaml` regenerated** (a test pins it to `defaultConfigText`), with the commented `jev:` block.
- **Existing tests edited beyond the `SCHEMA_VERSION` literal:** every schema pin in `test/runs.test.ts` and `test/record.test.ts` (version lists, counts, `max(version)`, the table list, the `route_decisions` column list) and the hand-built "back to version 1" drops in `test/runs.test.ts`. Any new schema needs these.

### 4. How to test

`npx vitest run test/config.test.ts test/jev.test.ts test/smart-route.test.ts test/record.test.ts test/router.test.ts test/runs.test.ts`: all pass. No network: `jevJudge` gets a fake `fetch`.

### 5. Known limits

- Nothing calls `jevJudge`, `recordJudgment` or `jevRung` yet.
- The `<attached_files>` marker applies with `routing.jev` absent too: such a message now reads as a document for the rules (deep) and the ladder classifier path. The plan asks for it (Task 2), but it is the one change not gated by `routing.jev`, so "byte for byte today" holds only for messages without that marker.
- `parseJev` requires exactly the level keys `"0"`–`"4"` and the three family keys. It does not check that probabilities sum to 1.
- `costUsd` counts input tokens only (output is free, spec §4). `ms` covers the whole call, including the body read.
- The schema number is provisional.

### 6. What the next stage needs to know

- Schema 8 since the merge (2026-11-29, the user moved Jev ahead of Guardrails, which renumbers to 9). A later migration after `MIGRATION_JEV` bumps `SCHEMA_VERSION` and the pins in `test/runs.test.ts` / `test/record.test.ts`.
- Record the judgment before `commit` with the `acted` you expect, then correct it with `setJudgmentActed` (the loser of a parallel first request gets `"none"`).
- `jevState(body, cfg, first)` takes the raw request body. `first` also decides whether `new_task` is asked and required by `parseJev`.
- `jevRung` ignores family and `cheapFails`. The family is `answer.family`, with any confidence.

## Jev router, Stage 2 (Tasks 4–5, 2026-11-26)

Spec §5, §6 (with amendment A), §7; plan Tasks 4–5. Everything here runs only when `routing.ladder` is true and `routing.jev` is set. With `routing.jev` absent, every pre-existing smart-route test passes unedited.

### 1. What it does

Jev now decides a ladder chat's first message. An opener binds a provisional chat/1, and the next person turn rebinds it. Every later person turn is checked: a higher rung upgrades once, a lower one is stored as `shadow_down`. With `routing.jev` set, every ladder pick (Jev, fallback classifier, rules, upgrade) borrows across families, leaves out broken models and prefers cheaper ones.

### 2. What it exports, and who uses it

- `smart-route.ts`:
  - `ladderPool(catalog, family, rung, format, opts?: { borrow?, broken? })` → `{ pool, rung, stepped, borrowed }`. With no `opts`: today's walk, `borrowed: false`. With `borrow`, each rung tries the family, then the other families in the order chat, deep, code, before stepping up. With `broken`, those models are left out; if that empties every rung, the walk runs again with them.
  - `brokenModels(db, now): Set<string>`: ≥ 2 client rows in the 24 h before `now` with `json_extract(error_json, '$.retry') = 'never'`, and no client success of that `served_model` after the latest one.
  - `pickWeighted(pool, price, draw, explore)` → `{ model, weighting }`.
  - Event `route.jev_failed` (kind `route`, json `{ error, kind: "first" | "turn" }`).
- `test/helpers/mock-jev.ts`: `startJev(answer)` (node:http on 127.0.0.1 port 0, records each parsed body, `delayMs` and `status` per answer), `jevReply(o)` (the documented response shape; `new_task` is always answered, and `parseJev` ignores it on a first message).

### 3. Decisions not in the plan, and why

- **Losing a parallel commit is detected by `judgmentId`.** `commit` returns the bound model even when a parallel request bound that same model first, so "won !== model" misses that loss. The Jev path checks `latestDecision(...).judgmentId === <this judgment>` instead (`mine`). The M11 and fallback paths are unchanged.
- **Jev-decided rows** (bind, provisional, rebind) carry `confidence`, `score` (Jev's 1–5 score rounded), `classifier_model` (the answering model), `classifier_prompt` (`JEV_PROMPT_VERSION`), `judgment_id` and `provisional` (1 or 0). Fallback rows leave `provisional` null. A Jev upgrade row carries `judgment_id` and, like any upgrade, `score` null.
- **The opener reason** is `opener (<opener to 2 decimals>)`, for example `opener (0.98)`.
- **A provisional chat over the cap** makes no Jev call on its next turn (fix round 2): it takes the bound path, whose cap guards block any move, so it stays provisional. **With no model for Jev's rung** it stays provisional too (acted `none`).
- **Judgments are recorded with acted `none`** (or `failed`) before any commit, then corrected with `setJudgmentActed` (`bind`, `provisional`, `rebind`, `upgrade`, `shadow_down`, or `none` for a lost race or a blocked move).
- **Upgrades borrow and weight too** when `routing.jev` is set (spec §6: "every ladder decision").
- **Test order:** in Task 5 the flow was written before its tests ran. The new tests were then run against the Task 4 `smart-route.ts`: 7 of 9 fail there. The two that pass, over the cap and Jev absent, are guards that already held.

### 4. How to test

`npx vitest run test/smart-route.test.ts test/jev.test.ts`: all pass. No network: Jev is `startJev` on a local port, and the fallback test points at `http://127.0.0.1:1/v1/systemone` with a 200 ms timeout.

### 5. Known limits

- On a first message, a Jev timeout adds `timeout_ms` (1 s by default) before the classifier's own wait. On a later turn the rules are free, so the turn only pays the timeout.
- `brokenModels` runs one query per ladder decision. Since the review pre-check, `+origin` makes both halves a range on `at` in `requests_window`; before that the planner took `requests_metrics (origin=?)`, a scan of every client row. It is still not a covering read: `error_json` is in no index, so each row in the 24 h range is looked up in the table. Test: "brokenModels reads requests through a range on at ...".
- A provisional chat whose Jev call fails on a turn takes the normal bound path for that turn: a signal first, then the rules upgrade, with no second Jev call (fix after the Stage 2 review). Its latest decision stays provisional until one of those moves it, so the next turn is judged as a first message again.
- `new_task` is stored and never acted on. Shadow downs never move the chat (spec §2).
- No Jev call is made for a chat bound before `routing.jev` was set, unless that chat's latest decision is a ladder one. It is then turn-checked like any bound chat.

### 6. What Stage 3 needs to know

- `route_judgments` rows: `kind` first for both a first message and a provisional re-judge; `acted` as in spec §5.4; `rung` the policy's rung, `bound_rung` the rung before the call (null on a first message). Cost is `cost_usd` (input tokens only).
- Decision rows: `weighting` and `borrowed` are set on every ladder decision while `routing.jev` is set, Jev-decided or not. `judgment_id` links a decision to its judgment (bind, provisional, rebind and Jev upgrades).
- Event `route.jev_failed` counts failures by `error`.

## Jev router (Tasks 1–7, 2026-11-26)

The whole feature in one place. The Stage 1 and Stage 2 sections above hold the per-task detail. Spec `docs/superpowers/specs/2026-11-26-jev-router-design.md` (amendments A and B); plan `docs/superpowers/plans/2026-11-26-jev-router.md`.

### 1. What it does

With `routing.ladder: true` and `routing.jev` set, TypeSafe's Jev decides a ladder chat's first message (family + rung). It binds an opener provisionally and checks every later person turn: one upgrade when its rung is higher, a stored `shadow_down` when lower. The ladder classifier and then the rules stay as the fallbacks. Every call is a `route_judgments` row, shown in the Routing page's Jev section and replayable with `scripts/route-eval.ts`.

### 2. What it exports, and who uses it

- `src/jev.ts` (questions, state, call, policy), `src/router.ts` (`recordJudgment`, `setJudgmentActed`), `src/smart-route.ts` (`ladderPool` opts, `brokenModels`, `pickWeighted`, the flow in `decideLadder`): see Stages 1 and 2 above.
- `src/dashboard/routing.ts` `jevSummary(db, w)` → `GET /routing` `jev`; `ui/pages/routing.js` `jevView(d)` (dashboard-api.md, ui.md). `routeSavings` overhead counts judgment cost.
- `scripts/route-eval.ts`: `node scripts/route-eval.ts --db <copy.db> [--since YYYY-MM-DD] [--turns] [--permute] [--show] [--config commons.yaml]`.

### 3. Decisions not in the plan, and why

- Stage 1 and 2 decisions are listed above.
- **Stage 3 fix:** a provisional chat whose Jev call fails takes the normal bound path (signal, then the rules upgrade) with no second Jev call. Only an ok answer with opener ≥ `opener_p` keeps it provisional with no move.
- **Review pre-check fixes:** over the cap, a later person turn makes no Jev call, whether the chat is bound (no turn check) or provisional (no re-judge, fix round 2), because no move can happen there; `brokenModels` reads through a range on `at` (`+origin`).
- **A rebind's `switched_from`** is the previous model only when the rebind picked a different one, as on the unbound path (fix round 2).
- **`route-eval.ts` with `--config`** also refuses `<data_dir>/commons.db`, the configured live file (fix round 2).
- roadmap.md and handoff.md are written by the manager at merge (another session held handoff.md); Task 7 Step 5 left them out on the manager's instruction.
- When a binding expires in the middle of a tool loop, the unbound path judges the newest user text with Jev, as the ladder classifier did before; an expired chat needs a fresh decision.
- **`jevSummary` latency covers every call,** failed ones included: the plan's six seeded `ms` give p50 200 and p90 1000 only that way. Counts are over ok rows, so `by_acted` never shows `failed` (that is `failures`).
- **`route-eval.ts`:**
  - It refuses any `--db` path ending in `.commons/commons.db` (both `./.commons` and `~/.commons`), before reading a config or touching the network.
  - Its spec §4 defaults are a literal, marked as a shortcut; `--config` reads the real ones.
  - `--permute` reuses `jevJudge` through a `fetch` wrapper that reverses the family options in the request body.
  - It does not simulate signals or pools: it compares the policy's rung with the stored first decision's rung.
  - With `--turns`, the "simulated rung" is the rung after any rebind or upgrade.

### 4. How to test

- `npx vitest run test/config.test.ts test/jev.test.ts test/smart-route.test.ts test/record.test.ts test/router.test.ts test/runs.test.ts test/route-savings.test.ts test/dashboard-api.test.ts`: all pass, no network.
- `route-eval.ts` has no test: it is a paid analysis tool over the tested functions. Offline checks:
  - `node scripts/route-eval.ts --db .commons/commons.db` exits 2 with "use a copy".
  - An empty copy prints zero counts and makes no call.

### 5. Known limits

- Thresholds (`small_p`, `strong_p`, `min_confidence`, `opener_p`) were tuned on 34 chats with almost no quality labels. Revisit them after two weeks of `route_judgments`.
- Downgrade and `new_task` are shadow only: stored and shown, never acted on.
- Jev reads only the newest message (≤ `max_chars`) plus at most `context_turns` earlier snippets of ≤ `context_chars` each, never a full transcript.
- Hebrew support is measured on our traffic (spec §10.1, amendment B), not documented by TypeSafe.
- `brokenModels` reads 24 h, so a model fixed an hour ago stays out until its next success.
- A Jev timeout on a first message adds up to `timeout_ms` before the fallback classifier's own wait.
- The `<attached_files>` document marker applies with Jev off too.
- The schema number (7) is provisional until memory and Guardrails merge.

### 6. What the next stage needs to know

- **Smoke done 2026-11-26** (plan Task 7 Step 6, user OK), run by the manager on its own `serve`: port 4100, a config copy, an empty db in the scratchpad. The daily `serve` was not touched.
  - 5 curl chats as the Open WebUI client (`smoke-jev-20261126-1..5`, `max_tokens` 300).
  - Jev: 6 judgments, all ok, model `jev-1.14.0`, prompt `598b3245`, 175–229 ms, about 850 input tokens each, $0.00022 in all. The chats cost $0.00032.
  - Chat 1 bound "hi" as a provisional chat/1 (`opener (0.98)`), then the task turn rebound it at deep/2 (`rebind; jev: middle`, borrowed). `switched_from` was set because the model changed.
  - The recipe, the TypeScript function, the database comparison and the Hebrew Japan trip all bound rung 2 (`jev: middle`); code and deep borrowed chat/2.
  - No rung 3: P(level 5) stayed under 0.35, even for the architecture comparison (score 4.07).
  - `/routing` returns the `jev` section. No `route.jev_failed` and no `route.smart_failed`.
  - `route-eval.ts --turns` on a copy matched: 6 calls, 0 failures, 1 opener, 1 rebind.
- Seen in the smoke:
  - `gpt-6-luna` has no price in the catalog, so its rows have no `cost_usd`, and the weighted pick gives it the same weight as the only priced chat/2 model. Price it in `commons.yaml`.
  - In the live db it returned 400 on every call; in the smoke it answered 200. The smoke db has no history, so `brokenModels` had nothing to filter.
  - 4 of 6 answers hit `max_tokens` 300 with empty visible content (reasoning models). That is the smoke's token limit, not routing.
- To go live: `routing.jev: { key: $TYPESAFE_API_KEY }` in `commons.yaml` (with `routing.ladder: true`). Restart `serve` only when no session has uncommitted `src/` edits.
- At merge:
  - Renumber `MIGRATION_JEV` after memory (7) and Guardrails (8), and bump the schema pins in `test/runs.test.ts` and `test/record.test.ts`.
  - Expect `src/AGENTS.md` / `test/AGENTS.md` line conflicts with the memory and OpenClaw Stage 0b branches.
- Handoff items left out of scope (spec §10.6): the trajectory masker breaks stored JSON (`route-eval.ts` counts those bodies as bad JSON); eval traffic is mixed into regret.

## Step-aware tool routing (2026-12-02)

- Config (`routing:`, all optional): `tool_worker` (a catalog model name; config refuses an unknown one), `max_tool_rounds` (default 6), `tool_result_max_chars` (default 4000, minimum 500).
- `smart-route.ts`, bound path with no new person text: when the request only adds tool results, the rounds of the current turn are under `max_tool_rounds`, and `tool_worker` is in the catalog, the call goes to the worker (`switchedFrom` = the bound model). The conversation's `bound_model` is not rewritten in the database. In the synthesis phase (the person's next text) or once `max_tool_rounds` is reached, the bound, stronger model answers. Fails open to the bound model if the worker cannot be resolved or would be an Anthropic model on an OpenAI-format request.
- Convergence (`guardToolContext`): with 3 or fewer rounds left a note is appended to the last tool result ("N tool round(s) left, wrap up"); at the cap `tools` is dropped and the note says tools are disabled and to answer from what was gathered. The same note is added when the client cut the tools itself (`tool_choice: "none"` or `tools: []` after at least one tool round, as Open WebUI sends at its own cap), because the model otherwise keeps requesting tools and Open WebUI shows "Tool-call iteration limit reached." Live config: `max_tool_rounds` 16, Open WebUI 20.
- `currentTurnToolRounds` counts assistant turns that carry tool calls (a batch of four calls is one round), so `tool_worker` stays on for all `max_tool_rounds` rounds.
- `server.ts` `guardToolContext`: renames a tool call whose name contains `<` or `>` (a model leaking `</arg_key>` markup) to `invalid_tool_call` and replaces its result with a clear error, in the next request (the stream itself is not rewritten); cuts new tool results (only those after the last real user text, so the earlier prefix and the upstream prompt cache stay intact) to `tool_result_max_chars` (75% head, 25% tail, a "truncated" marker between), and removes `tools` from the request once `max_tool_rounds` is reached so the model must answer.
