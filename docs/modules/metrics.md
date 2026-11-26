# Module notes: dashboard metrics (M6 stages 3a and 3c)

Files: `src/dashboard/metrics.ts` (row SQL shared with `src/dashboard/queries.ts`). Tests: `test/metrics.test.ts` (17), plus the `metrics` route and the query counter in `test/dashboard-api.test.ts`; the golden values `test/fixtures/metrics-stage3a.json`. Plan: Task 13 and stage 3c (Tasks 16b, 16c) of `docs/archive/plans/2026-10-22-m6-evidence-chat-dashboard.md`; M6 spec §8, §6.2, §13, the `memory_baseline` spec-change table; module docs `evidence.md` §5–6, `profiles.md` §5–6, `dashboard-api.md`.

## 1. What it does

Every §8 metric is one function `(db, range, group?) → MetricValue`: a row query over the evidence tables that reads `requests` only through a covering index (`requests_window`, `requests_conversation`, schema v2; never a body column, never `delta_json`) and a pure reduction of those rows, with "n/a" and a reason when it cannot be computed.
Grouping by engine version, profile, model or project runs the same reduction over each key's rows; costs come from each row's engine-run price snapshot.
Each metric with a §8 Warn column carries `warn`, compared with `DEFAULT_THRESHOLDS` or `config.dashboard.thresholds`; `metric()` caches results for 60 s.
Stage 3c: one dashboard call reads each row source once per window (`share`), whatever the number of metrics, group keys and warning windows; on the reader's connection the request-window sources come from closed hours kept in memory (`dashboard-api.md` §2).

## 2. What it exports, and who uses it

- `type Range = { from: string; to: string; tz: string }`: local dates `YYYY-MM-DD`, both included, in the IANA zone `tz` (the API builds them from `range=1d|7d|30d`, ending today in `tz`).
- `type Group = "version" | "config" | "profile" | "model" | "project"` (`config` M10.6: the row's engine run `config_hash`, so a `commons.yaml` change splits like a code version).
- `type MetricValue = { value: number | null; reason?: string; groups?: Record<string, number | null>; warn?: boolean }`. `reason` is set when `value` is null. `groups`: with a `group`, one value per key (rows without the key under `(none)`; a key whose rows do not apply is `null`); without one, the metric's own split, where §8 names one: `overhead_spend_usd` by purpose, `unknown_cost_rows` by reason (`no_price`, `null_usage`, and `error` rows listed apart), `cache_read_share` by model, `commons_added_ms_p95` parts (`identity`, `route`, `context`), `error_rate` by owner, `context_status_split` and `save_outcome_mix` shares, `reflection_failure_rate` (`parse`, `save`, `call`, `partial`), `flag_rate` per label, `memory_baseline_win_rate` (`better`, `worse`, `extra_input_tokens`). `warn` is present only on metrics with a threshold.
- `METRICS: Record<string, (db, r, group?) => MetricValue>`: the 33 §8 names plus §5's `redactions_per_day` and `promote_failures` (M6 closing fixes), and the 18 of M10.6 §4, and memory Stage 1's five sensors (58 in all), warnings at the defaults.
- `DEFAULT_THRESHOLDS`: `overhead_spend_usd` 0.15 (overhead / agent), `unknown_cost_rows` 0, `cache_read_share` 10 (points lost by a model), `cache_breaks` 0 (per day), `upstream_ttfb_ms_p95` 1.5 (× 30-day median), `commons_added_ms_p95` 300, `embed_timeout_rate` 0.1, `error_rate` 0.005 (owner commons), `context_status_split` 0.1 (timeout + error), `judge_silent_rate` 0.1, `reflection_failure_rate` 0.05 (parse), `memory_baseline_win_rate` 0 ((worse − better) / judged), `memory_correction_rate` 0.2, `unassigned_queue` 20, `stale_open_turns` 0, `unjoined_tool_call_share` 0.01, `translation_fault_rate` 0.005, `conversation_splits` 0, `dashboard_api_ms_p95` 150, `promote_failures` 0 (§8 Maintenance); M10.6: `requests_per_turn_p95` 10, `tool_error_rate` 0.1, `oversized_tool_results` 0, `searches_per_turn_p95` 4. Warn when the checked number is **over** the threshold.
- `metric(db, name, r, group?, thresholds?, read?, measure?)`: `thresholds` over the defaults, cached per database and `(name, from, to, tz, group, thresholds, measure)` for 60 s; `measure` (M10.6: `{ tool_result_warn_chars, search_tools }`, `config.measure` from `api.ts` for `metrics` and `inbox`, else `MEASURE_DEFAULTS` = the config defaults 30000 and `["search_web"]`) reaches each `reduce` beside `db`, `w`, `read`; an unknown name throws. `read` (stage 3c) is the call's `share(db)`: pass the same one to every metric of a call (`api.ts` does for `metrics` and `inbox`); omitted, the metric gets its own.
- `share(db): Read` and `type Read = (source, window) => rows` (stage 3c): memoizes each row source per `(source function, fromIso, toIso)` for the life of one call. Sources never change the rows they return (the definitions only filter them), so metrics, their group keys and their warning windows can share one array. `METRICS[name]` uses a fresh one per call.
- M10.6 Stage 3: `toolsReport(db, range, measure?, read?)`, the `GET tools` answer from the tool metrics' own sources (baseline.md §2).
- `splitPairs(db, window)`: the §6.2 split pairs `{ b, a, kind: "trimmed" | "key_change", profile, project }` (a `Read` source: `read(splitPairs, w)`); `REQUEST_PATH_CODES`.
- Users: `api.ts` (`GET metrics?names&range&tz&group` → `{ range, group, metrics: { name: MetricValue } }` with `config.dashboard.thresholds`; `GET inbox` threshold breaches over 7 days and split pairs; `GET settings` `dashboard_api_ms_p95` over 30 days).

Definitions as built (rows in `[from 00:00, to + 1 00:00)` of `tz`; "client row" = `origin = 'client'`; "agent row" = client, `purpose is null`, not `count_tokens`; percentiles are nearest-rank):

| metric | value |
|---|---|
| `agent_spend_usd`, `side_spend_usd`, `overhead_spend_usd` | Σ known cost (reported, else priced from the row's run snapshot) of agent rows / client side rows / `origin = 'commons'` rows |
| `unknown_cost_rows` | rows with unknown cost and `ok = 1` (no price, or NULL usage) |
| `cache_read_share` | agent rows with usage, `ok = 1`, kind anthropic or openai: anthropic `Σcache_read / Σ(input + cache_read + cache_write)`, openai `Σcache_read / Σinput`; null when kinds mix |
| `cache_breaks` | agent rows with usage in `(conversation, seq)` order: pairs of one conversation and model where `cache_read` falls under half while the prompt grew |
| `upstream_ttfb_ms_p50/p95` | `first_byte_ms` of client rows, `ok = 1`, streamed |
| `client_ttfb_ms_p95` | `commons_ms + first_byte_ms` of the same rows |
| `commons_added_ms_p95`, `context_ms_p95` | `request_meta.commons_ms` of client rows; `context_ms` of any row |
| `embed_timeout_rate` | failed / all request-path embeddings (`origin commons`, purpose `embedding`, no reflection run, not `cv_commons`); every failed one counts, timed out or not (a request-path embedding fails almost only by its 200 ms timeout) |
| `error_rate` | (failed client rows + `refusal` and `auth` events + request-path `error` events of owner commons not tied to a failed row) / (client rows + `refusal` and `auth` events) |
| `context_status_split` | (timeout + error) / turn-starting requests with a context status (`request_meta.context_status`); groups `ok`, `cached`, `empty`, `timeout`, `error`, `skipped`, `budget` (M7 Task 7: a turn whose new memories the per-conversation budget dropped; not a fresh retrieval for `injected_per_turn`) |
| `injected_per_turn` | mean injected context items per turn start whose status is `ok` or `empty` |
| `below_floor_share` | context items with `injected = 0` / all, of requests in range. Since M7 Task 7 `injected = 0` also covers hits dropped by no-repeat or by the budget (no reason column, spec §7), so in long chats the number mixes floor misses with repeats |
| `judge_silent_rate`, `judge_ms_p95` | over decisions whose judge was asked (not `not_asked`, not null) |
| `save_outcome_mix` | count of decisions; groups the share per outcome |
| `reflection_failure_rate`, `memory_yield` | runs with a failure or `failed > 0` / runs; mean `saved` of runs without a failure |
| `memory_baseline_win_rate` | latest engine version's `memory_baseline` results with a verdict: better / judged |
| `memory_correction_rate` | user actions on reflected memories / Σ `reflection_runs.saved` |
| `unassigned_queue` | active `_unassigned` memories, now |
| `abandoned_turn_share`, `stale_open_turns` | abandoned / turns started in range; turns open whose start is over 24 h ago, now |
| `unjoined_tool_call_share` | tool calls with no result and a later request in the conversation / tool calls |
| `switch_rate`, `translation_fault_rate` | switched / client alias requests; parse faults / translated requests |
| `conversation_splits`, `first_message_collisions` | split pairs whose later conversation started in range; chat conversations started in range sharing their profile's first-text hash |
| `flag_rate` | open annotations created in range per 100 turns started in range |
| `dashboard_api_ms_p95` | `json.ms` of `dashboard.timing` events |
| `cost_per_turn_usd_p50/p95` (M10.6) | Σ cost of each turn started in range: its agent rows (`turn_id`) and the side rows between its start and the next turn's start; a turn with a row of unknown cost (no price, NULL usage) is left out and counted in `reason` beside the value; an error row counts 0 |
| `cost_per_conversation_usd_p50/p95` | the same over every client row of each conversation started in range (`cv_side`, `cv_commons`, `cv_dashboard` left out) |
| `agent_input_tokens_p50/p95` | prompt size of agent rows with usage: anthropic `input + cache_read + cache_write`, openai `usage_input` (it holds the cached part) |
| `base_overhead_tokens_p50` | prompt size of the first agent row (by seq) of each conversation started in range, when it has usage |
| `requests_per_turn_p50/p95` | agent rows per turn started in range |
| `model_spend_share` | groups: each served model's share of the known agent spend (an unpriced model 0); value: the largest share |
| `tool_def_share` | Σ (`tools_bytes` / 4) ÷ Σ prompt size, agent rows with both; ≈, 4 bytes per token is an estimate |
| `tools_offered_mean` | mean `tools_offered` of agent rows that have it |
| `tool_calls_by_name` | tool calls by requests in range; groups: calls per name |
| `tool_result_chars_p95`, `tool_error_rate` | over calls with a result and the column set: p95 `result_chars`; `result_error = 1` / calls with a flag; groups per name. Exact for Anthropic (`is_error`), by text for OpenAI (`textError`, record-and-turns.md), so the page shows it with "≈" |
| `oversized_tool_results` | calls with `result_chars` over `measure.tool_result_warn_chars` |
| `tool_unused_share` | names offered in range never called in range / names offered; offered = every `tools_names` written in range plus, per conversation, the names in effect at its first row in range (written earlier, unchanged since) |
| `searches_per_turn_p95` | per turn started in range, calls by its agent rows to a name in `measure.search_tools`; a turn without one counts 0 |

The tool and shape metrics read the columns of schema 4 (`record-and-turns.md`) and are n/a `recorded before M10.6` (with what is missing) when no row in range has them; the cost and turn metrics need no new column.
| `redactions_per_day` | Σ `request_meta.redactions` of the range's request rows ÷ days; `groups` = the sum per local day (every day of the range, 0 when none). A row with NULL (pre-M6) stays out; n/a when no row has a count. The count is once per stored body holding the value (evidence.md §5): one secret in request and delta under `full` counts twice |
| `turns_detected`, `reflections_run`, `candidates_extracted`, `candidates_admitted` | memory Stage 1 §5: the range's counts from `sensorCounts` (`sensors.md`), one read per window for all five; n/a when the range holds no client chat request and nothing counted; no warning (the alerts are `sensors.md`'s) |
| `embed_success_rate` | ok / all embedding calls (`endpoint = 'embeddings'`, every caller) in range, from the same counts; n/a with none |
| `promote_failures` | events code `memory.promote_failed` in range; never also `maintenance.failed`, the same failure's twin (evidence.md §6); n/a when no maintenance event (no pass) in range |

## 3. Decisions not in the plan, and why

- **`conversation_splits` reads no body.** §6.2 detects a date-variable split by comparing system prompts; this needs `request_json`, which metrics must not read (§11.2). Instead a `key_change` split (review round 1: was `date`; the spec records the new definition) is "B opens with A's first text (same `first_text_hash`, same profile, B started within 24 h after A's last request) and starts mid-history": its first turn's prompt is not its first person text, which a fresh chat never shows. A collision (a new chat opening with the same words) starts at its first message and is not a split. Trimmed history follows §6.2 exactly, hashing the masked `turns.prompt_text`.
- **`memory_baseline_win_rate` takes its rows by the annotation's label** (stage 3b: `join annotations a on a.id = res.annotation_id where a.label = 'memory_baseline'`, allowed since schema v3) and reads the arms from `eval_results.detail_json` (`$.with_memory.usage_input`, `$.without_memory.usage_input`, written by `eval.ts`). Stage 3a read the label from `detail_json` because the annotation could not hold it yet; `test/metrics.test.ts`'s `build()` now inserts the annotations its eval results point at (resolved, before the range, so no flag count moves). The latest version is the engine version of the newest eval run with such a result; the range is ignored (verdicts belong to versions, not days). The mean extra input tokens covers every case of that version with both arms, judged or not; a "same" verdict and a pending case have `passed` null and carry no verdict.
- **Values follow the range; three warnings keep §8's window** (review round 1): `overhead_spend_usd` warns over the 7 days ending with the range, `memory_correction_rate` over the 30 days, `cache_read_share` week over week (those 7 days against the 7 before), whatever range is asked (`warnDays` on the definition). So a 1-day `memory_correction_rate` can be n/a and still warn. The `upstream_ttfb_ms_p95` warning compares the range's p95 with the median over the 30 days ending with it.
- **A metric with a threshold always carries `warn`**: `false` when there is nothing to check (n/a).
- **`stale_open_turns` and `unassigned_queue` are the state now** and ignore the range.
- **`error_rate`**: `auth` events (the 401 of `require_token`) count with refusals; the request path is the server's own codes (`REQUEST_PATH_CODES`: `context.failed`, `route.binding_failed`, `record.write_failed`, `record.turn_failed`, `record.context_items_failed`, `record.price_failed` (M6.5), `server.internal`); a failed row's owner is its error event's (`unknown` without one). Worker and CLI errors (`memory.promote_failed` among them) are not the request path, so a failed promotion (two events: `memory.promote_failed` and `maintenance.failed`) is never counted here, and never twice anywhere (carried note).
- **`memory_correction_rate` counts actions, not audit rows:** a restore audits two rows (counted on the one that stays active), a move audits its chain (counted on the active row), a delete or undelete audits every row of its chain at one instant (counted once per instant). Reflected = `source_conversation_id` set in the audit's before or after value, so deleted memories still count.
- **Group keys:** version = the row's engine run (`request_meta.run_id`; decisions their own `run_id`; reflection runs the run of their first own call; events their `run_id`); profile as in `dashboard-api.md` §3; project = the conversation's (memory metrics: the memory's). Metrics with no source for a key put every row under `(none)`; a row that has no such key at all is left out of the groups: `error_rate`'s events have no model, so `group=model` splits the request rows only (review round 1).
- **`embed_timeout_rate` is the request path only:** embedding rows in `cv_commons` (the CLI) and `cv_dashboard` (preview, eval; review round 1) stay overhead and are left out.
- **Unknown cost** is never 0 in a value: an unknown row adds nothing to a spend sum and is counted by `unknown_cost_rows`; a spend over rows that are all unknown is 0, over no rows n/a.

M10.6 Stage 2 (Tasks 5–7):
- **A turn is read whole, by conversation:** `turnUnits` takes each turn start in the window (`requests_window`) and every request of its conversation from that start to the next turn's start through `requests_conversation` (which covers `turn_id` and every priced column), so no index changed. Agent rows join by `turn_id`; side calls get no turn id (`TurnTracker` never sees them), so they belong to the turn whose span holds them (Open WebUI's title and follow-up calls come right after the answer). Grouping keys are the start request's, so a group holds whole turns. Conversations (`conversationUnits`) group by each row's own keys, so `group=model` splits a conversation's cost by the model of each row.
- **Unknown cost leaves the turn (or conversation) out** (Review Focus 5), never 0; an error row (usage dropped by design, listed apart in `unknown_cost_rows`) counts 0 and does not drop its turn. The count of left-out units is in `reason` beside a value (`reason` was only set with a null value before).
- **`agent_input_tokens` uses the existing prompt size** (`promptSize`), not the spec's literal `input + cache_read + cache_write`, which would count an OpenAI row's cached tokens twice.
- **`model_spend_share` needs a value:** the largest model's share (how concentrated spend is); the per-model shares are the groups and sum to 1.
- **`requests_per_turn_p95` carries its threshold from Task 5**, where it is built (the plan lists it under Task 6).
- **`measure` travels like `thresholds`**, an argument of `metric()` and of each `reduce`, never a global; `METRICS[name]` uses the defaults.
- **`tool_unused_share` on change-only names:** a conversation whose names were written before the window and stay NULL in it still offers them (one look back per conversation in the window through `requests_conversation`).
- **`config` group:** every source with a `version` key also selects `e.config_hash as config` (reflection runs: their first own call's run; sources with no run: `null`, so `(none)`).
- **Golden values:** `test/fixtures/metrics-stage3a.json` gains the 18 new names, written by this code from `build()`; every earlier entry is byte-for-byte unchanged. `build()` gains `requests.turn_id` on its agent rows, tool names, sizes and an error flag on its three tool calls (no new call, so `unjoined_tool_call_share` keeps its value), and shapes on `a1`, `a2` (names unchanged: NULL), `lc1`.

Stage 3c (Tasks 16b, 16c; no definition changed, the golden test holds every value):
- **`share` is a function, not the plan's `Window` object**: `Window` already names the time window in `queries.ts`; a memo keyed by the source function lets a definition's `reduce` read another window (`cache_read_share`'s previous one, `upstream_ttfb_ms_p95`'s 30 days) or a derived source (`prevShares`, `ttfbMedian`) once per call, not once per group key.
- **`stale_open_turns` reads the open turns only** (partial index `turns_open`): the value is the same, but with a `group` a key that has no open turn is now absent where it showed 0. This is the one difference from the stage 3b answers; the golden test drops those zero keys and says so.
- **Bounded scans:** `conversation_splits` reads the B conversations through `conversations_first_at` and every A candidate in one read through `conversations_last_at` (by profile, in index order), and hashes each conversation's prompts once per call (30 days at §11.1 scale: 33.7 s → 0.5 s); the baseline pool starts from `context_items_injected`; `first_message_collisions` uses `conversation_meta(profile, first_text_hash)`. The indexes are `DASHBOARD_INDEXES` in `src/db.ts`, created on every open (no schema version).
- **Cheaper, same arithmetic:** spends and `unknown_cost_rows` look prices up per row (`costLookup`, a row's price memoized by the row) instead of building a Map; `error_rate` keeps the request rows as they are (events carry `src: "event"`); `cache_breaks` sorts by code units (only the order inside a conversation counts); `percentile` sorts a `Float64Array` when every value is a number (a null keeps the comparator, so the answer is unchanged).

## 4. How to test

```bash
npx vitest run test/metrics.test.ts
```

Memory Stage 1c: 23 in the file; the name list and the stage-3a golden comparison (the five sensors left out, as `promote_failures` is) changed, and `test/sensors.test.ts` checks the five metrics against `sensorCounters`. Prints `Tests  17 passed (17)` (M10.6 Stage 2: 23 in the file, three of them new: turn and cost metrics, tool metrics, `config` group). `build()` writes one database by hand (two engine runs with different sonnet prices, NULL usage, an unpriced model, errors, a side call, own calls including request-path embeddings and a reported judge cost, turns, context items, tool calls, events, decisions, reflection runs, audit rows from real `MemoryStore` calls, split and colliding chats, flags, eval results); every expected value is computed in a comment beside its assertion. The empty-database test asserts all 33 names, each n/a with a reason. Stage 3c adds the golden test (every metric, ungrouped and by each group, 7 days UTC and 30 days Asia/Jerusalem, equal to `test/fixtures/metrics-stage3a.json`, written by the stage 3b code) and the rollup equivalence test (every metric, Overview, cost by each group, models and errors with kept hours equal to the plain reads, over UTC, Asia/Jerusalem across the spring change and Asia/Kolkata's half-hour days; a row written late into a kept hour is read again). `npm test` for the whole suite (550).

## 5. Known limits

- **Volume, not body size, is the cost.** Every `requests` read is a covering-index seek or a single row by id (the EXPLAIN tests in `dashboard-api.test.ts` and the bench hold it). Since stage 3c a call reads each source once, but the metrics are still reductions of rows: at §11.1 scale a cold `metrics` (30 days, by profile) or `inbox` takes seconds of JS and of the sources that are not kept by hour (decisions, runs, turns with their status, tool calls, audit rows, flags, events of `error_rate`); the 60 s cache serves the calls after it. The numbers are in `dashboard-api.md` §4.
- **`stale_open_turns` uses the wall clock**, so it is the only metric whose value changes without new rows.
- **`cache_read_share` with mixed kinds has no single value**; a group whose rows mix kinds (e.g. `group=version`) is null too. Rows of kind `unknown` (pre-M6, not in the catalog) are left out.
- **`conversation_splits` without a turn**: a chat whose first request opened no turn (a side call recorded first) cannot be judged mid-history and is never a `key_change` split.
- **`first_message_collisions` counts both members** of a colliding pair started in range, and also counts a `key_change` split's later half (same first text by definition).
- **The 60 s cache is per process and database object**; a `group` or thresholds change is a new key. `METRICS[name]` itself is never cached.
- **`tool_unused_share` counts names, not conversations:** a tool offered in one chat and called in another is "used".
- **`cost_per_*` rows outside the range:** a turn or conversation started in range counts all its rows, including those after the range ends.
- **`redactions_per_day` grouped** (`group=…`) gives each key its own Σ ÷ days; the per-day split is only on the ungrouped value.

## 6. What the next stage needs to know

- **`memory_baseline` results** come from `eval.ts` (`eval.md`): the label on the annotation, the arms' usage in `detail_json`, `passed` 1 / 0 / null set by the person's verdict (`POST eval/results/…`).
- **A new metric** is checked by the plan test ("every metric and list query plan uses an index and no body column") and by `npm run bench:dashboard`: a query that filters on `origin` or orders by `at` may make SQLite pick `requests_metrics` or a non-covering scan (`dashboard-api.md` §3 shows the workarounds).
- **Stage 4 (Overview, Inbox):** tiles call `GET metrics?names=…&range=1d|7d|30d&tz=<browser zone>`; a null value shows "n/a" with `reason`; `groups` carry the split to draw; `warn` marks a breach. For the D1 comparison pass `group=profile` (keys `agent`, `librechat`, `openwebui`, `commons`).
- Adding a metric: one entry in `DEFS` (rows with `version`, `config`, `profile`, `model`, `project` columns where they exist, and a reduce returning `{ value, reason?, groups?, check? }`), a threshold in `DEFAULT_THRESHOLDS` when §8 has one, and a hand-computed test.
