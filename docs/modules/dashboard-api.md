# Module notes: dashboard HTTP, read and write API, spend cap (M6 stages 3a and 3b)

Files: `src/dashboard/http.ts`, `src/dashboard/spend.ts`, `src/dashboard/api.ts`, `src/dashboard/queries.ts`, and from stage 3b `src/dashboard/actions.ts`, `src/dashboard/own.ts`, `src/dashboard/rebuild.ts`; the mount in `src/server.ts`; `serve` and the `dashboard` command in `src/cli.ts`; `scripts/bench-dashboard.ts` (`npm run bench:dashboard`). Tests: `test/dashboard-security.test.ts` (7), `test/dashboard-api.test.ts` (10), `test/dashboard-actions.test.ts` (8), one in `test/cli.test.ts`; helpers `test/helpers/seed.ts`, `test/helpers/plans.ts` (stage 3b: the query-plan check shared with the bench), `test/helpers/mock-upstream.ts` (`uiDir`, and from 3b `worker`). Plan: Tasks 11–12 and 14–16 of `docs/superpowers/plans/2026-10-22-m6-evidence-chat-dashboard.md`; M6 spec §7.2, §9.2–9.5, §10, §11, §13. Metrics: `metrics.md`; eval, rebuild and preview search: `eval.md`.

## 1. What it does

`commons serve` mounts the dashboard under `/_commons/` on its 127.0.0.1 listener: Host pinned to `127.0.0.1:<port>` / `localhost:<port>`, a one-time token traded for an in-memory session cookie, writes only as JSON from the dashboard's own origin, the §10.5 headers on every response, static files from `ui/`.
`/_commons/api/v1/` answers every GET of §9.2 from the evidence tables, validated with zod, lists by `(at, id)` cursor, never reading a body column outside `requests/:id`, `requests/:id/forwarded` and the export; and every POST of §9.3 through the CLI's own store functions, reflection, compare and eval.
`spend.ts` holds the daily spend cap (D5) with each action's estimate, and the day arithmetic in a time zone that the API and metrics share.

## 2. What it exports, and who uses it

From `src/dashboard/http.ts` (used by `cli.ts` `serve`, `startCommons`):
- `type DashboardDeps = { config, catalog, db, store: RecordStore, memory: MemoryStore, event, port, uiDir, worker?, runId }` (as pinned).
- `type Dashboard = { handle(req, res): Promise<boolean>; oneTimeToken(): string }`; `createDashboard(deps): Dashboard`.
  - `handle` returns `false` for any path that is not `/_commons` or under `/_commons/` (the server then runs the gateway). Order: Host check (403) → API (`/_commons/api/v1/…`): method GET/POST only (405); POST needs `Content-Type: application/json` and `Origin === "http://" + Host` (403); the session cookie (401); the route (404); zod and missing rows as `ApiError` (400/404/409 …, body `{ error }`); any other throw → 500 plus an `error` event `dashboard.failed`. Non-API: GET only; `/_commons` → 308 to `/_commons/`; `/_commons/?t=<token>` → a valid token sets `commons_session=<random>; HttpOnly; SameSite=Strict; Path=/_commons` and 303 to `/_commons/`, a used or stale one is 401; anything else is a static file of `uiDir` (`index.html` for `/_commons/`; a path outside `uiDir` after decoding, `..`, `%2e%2e`, `..%5c`, is 403; a directory or a missing file 404).
  - Every response under `/_commons/` carries the §10.5 CSP, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`; API responses `Cache-Control: no-store`. A `Download` answer is sent with its content type and, with a filename, `Content-Disposition: attachment`.
  - Each API call emits `{ kind: "dashboard.timing", code: "<METHOD> <route path>", json: { ms } }`; over 150 ms (`/overview` 300 ms) also `dashboard.slow_query` with `{ ms, budget }`.
  - `oneTimeToken()` mints a token (24 random bytes, base64url), keeps only its sha256 (compared with `timingSafeEqual`), retires the previous one, and writes it to `data_dir/dashboard.token` (mode 0600; the profile ACL on Windows, §10.2). A successful exchange mints the next one, so the file always holds an unused token.
- `ServerDeps.dashboard?: Dashboard` (`src/server.ts`): read per request; a URL starting with `/_commons` goes to `handle` first. With no dashboard, or for any other path, the gateway runs exactly as before.
- `cli.ts`: `serve` creates the dashboard after `listen` (its Host check needs the bound port), `uiDir` = `<repo>/ui`, and prints `dashboard (a one-time link; commons dashboard prints a fresh one):` with `http://127.0.0.1:<port>/_commons/?t=<token>`. `commons dashboard [--config path]` prints the same URL from `data_dir/dashboard.token` and `config.port`; exit 1 `no dashboard token: start commons serve first`, exit 2 with a positional.

From `src/dashboard/spend.ts` (used by Stage 3b's spending routes, the API and metrics):
- `spentToday(db, timeZone, now?): number`: Σ known cost of `origin = 'commons'` rows dated today in `timeZone` whose purpose starts with `DASHBOARD_PURPOSE` (`"dashboard."`) or whose conversation is `DASHBOARD_CONVERSATION` (`"cv_dashboard"`); priced from each row's run snapshot; an unpriced embedding row counts `EMBED_BOUND_USD` ($0.001), any other unknown-cost row (a failed call, its usage dropped) adds nothing (§3).
- Stage 3b: `estimateUsd(catalog, model, format, inputChars, outputTokens): number | null` (input at 3 characters per token, rounded up; null without an `in` and `out` price), `embedUsd(catalog, model, inputChars)` (catalog price, else `EMBED_BOUND_USD`).
- `checkSpend(db, config, estimateUsd, now?)`: `{ ok: true }` while `spent + estimate ≤ dashboard.daily_spend_cap_usd`, else `{ ok: false, spent, cap }`; the day follows `config.timezone`.
- Shared: `SNAPSHOT_ONLY` (an empty `Catalog`: `priceRequests` then prices only from `price_json`), `PRICED_COLUMNS` / `PRICED_JOINS` (the columns pricing needs, no body), `addDays(date, n)`, `dayStart(date, tz)` (the UTC instant a local date begins, DST-correct).

From `src/dashboard/api.ts`:
- `type Route = { method, path, handle(params, query, body): unknown }` (as pinned; `handle` may return a promise, `http.ts` awaits it); `ApiError(status, message)`; `Download(body, contentType, filename?)`.
- `readRoutes(deps): Route[]`: `overview?range=1d|7d|30d&tz`, `inbox`, `conversations?client&profile&project&model&from&to&has_error&has_flag&min_cost&q&cursor&limit`, `conversations/:id`, `requests/:id[?full=1]`, `requests/:id/forwarded` (3b), `memories?project&global&unassigned&state&kind&source&q&cursor&limit`, `memories/:id`, `memories/preview?q&project` (3b), `reflection/runs?failure&cursor&limit`, `reflection/runs/:id`, `cost?range&tz&group=day|model|provider|profile|project|purpose`, `models?range&tz`, `compare/groups/:id`, `errors?range&tz`, `annotations?status&label&target_kind&cursor&limit`, `annotations/export.jsonl?status&label`, `eval/runs`, `eval/runs/:id`, `settings[?sizes=1]`, and (Task 13) `metrics?names&range&tz&group`. Query parameters: `tz` an IANA zone (default UTC), `range` default `7d` (`models` 30d), `limit` 1..200 (default 50), flags `0|1|true|false`, `from`/`to` a `YYYY-MM-DD` (UTC day; `to` includes it) or an ISO instant, `cursor` only as returned. A failure is 400 `<field>: <zod message>`.
- Lists answer `{ items, next }`, `next` = base64url of `<at>|<id>` of the last item (`null` on the last page), ordered `at desc, id desc` (conversations by `last_at`, memories by `updated_at`, annotations by `created_at`, runs by `at`).

From `src/dashboard/actions.ts` (stage 3b; `http.ts` compiles it with `readRoutes`):
- `writeRoutes(deps): Route[]`, every POST of §9.3, bodies validated with zod (400 `<field>: <why>`):
  - `memories {kind, title, content, project | global: true, valid_from?}` → `saveMemory` with source `dashboard` and `onDecision` (`writeDecision` under the serve run) → the `SaveDecision`. `_unassigned` is refused (400), as in the CLI.
  - `memories/:id/correct {content, title?, valid_from?}` → `correctMemory` (source `correction`) → `{ live, superseded }` or `{ scheduled }`; a superseded or scheduled row is 409 with the store's message, which names the live memory.
  - `memories/:id/move {project | global: true}` → `store.move(…, "dashboard")` → the row; `memories/:id/delete` → `store.remove(id, "dashboard", "dashboard")` → `{ deleted: ids }`; `memories/:id/restore` → `restore` when the row exists, else `undelete` (as the CLI dispatches) → `{ restored }` or `{ undeleted }`. Rows come without the vector (`has_embedding`).
  - `annotations {target_kind, target_id, label, ref_id?, note?}` (404 when the target does not exist; a memory counts while it has audit rows) → the row; `annotations/:id/resolve {status, resolution?}` → the row (`resolved_at` set, null again for `open`).
  - `reflection/run {conversation_id}` → `reflectNow` then `maintain`, as `commons reflect --now` → `{ run, maintenance }`; 409 `conversation … is being reflected` while another holder has the claim. `reflection/dry-run {conversation_id, from_turn?, to_turn?}` → `dryRun` (`eval.md`) → `{ conversation_id, from_turn, to_turn, turns, parse_ok, items, invalid }`; saves nothing. Both 409 when memory is disabled (no worker).
  - `compare {request_id, models (at most 8), body: client | forwarded, annotation_id?}` → `runCompare` (`forwarded` = `rebuildClientBody`) → the `CompareResult`; the group is stored on the annotation. An OpenAI body to an anthropic-kind model is 409 `commons.format_mismatch: …` before any call or row.
  - `eval {annotation_ids[] | status}` → `runEval(…, "dashboard")`; `eval/results/:eval_run_id/:annotation_id {passed? | verdict?, note?}` → `recordVerdict` (`eval.md`).
  - Store refusals keep the store's message: `… not found` is 404, every other refusal 409. A model call that fails inside reflection is 502 with its code.
- Spending actions (compare, add, correct, run, dry-run, eval, and the GET preview) ask `spendRefusal` before any call; a refusal is 409 with the reason (§3).

From `src/dashboard/own.ts` (stage 3b): `ownCalls(deps, conversationId = cv_dashboard)` (own-call deps; outside `cv_dashboard` with `purposePrefix: "dashboard."`), `embedder(deps, timeoutMs)` and `judgeOf(deps)` (only with their provider's key, as the CLI decides), `contextDeps(deps)` (the request path's: `inject_limit`, 300 ms, `REQUEST_EMBED_MS`), `spendRefusal(deps, parts)`, `logOf`, `todayOf`.

From `src/dashboard/queries.ts` (the SQL; used by `api.ts` and `metrics.ts`): `PROFILE_SQL`, `ROW_JOINS`, `TURN_START_JOIN`, `Window`, `windowOf(from, to, tz)`, `rangeWindow(range, tz, now?)`, `percentile(values, p)` (nearest rank), `promptSize`, `isCacheBreak(prev, cur)`, `encodeCursor` / `decodeCursor`, `costOf(rows)`, `windowRows`, `turnStarts`, `isoWeek(now?)`, `baselineSample(db, now?)`, and one function per route (`overview`, `inbox`, `listConversations`, `conversationDetail`, `requestDetail`, `requestBodies`, `listMemories`, `memoryDetail`, `listReflectionRuns`, `reflectionRunDetail`, `cost`, `models`, `compareGroup`, `errors`, `listAnnotations`, `evalRuns`, `evalRun`, `storage`, `settings`). Stage 3b moved `exportAnnotations` to `src/eval.ts`, where the plan pins it.

What the main answers hold:
- `overview`: `spend { agent, side, overhead, unknown_rows }`; `profiles[<profile>] = { requests, turns, cost, context: { ok, cached, empty, timeout, error, skipped }, open_flags }` (D1: `agent`, `librechat`, `openwebui` side by side, plus `commons` for `cv_commons` own calls); `top_conversations` (10 by cost); `inbox_count`; `storage`.
- `inbox`: `unassigned`, `open_annotations`, `new_error_codes` (first seen this ISO week), `ui_memory` (conversations with `ui_memory` requests this week), `parked` (`last_failure = 'save'`), `baseline_sample`, and from Task 13 `threshold_breaches` (every metric warning over 7 days at the configured thresholds) and `conversation_splits` (the pairs).
- `conversations/:id`: `conversation` (row + meta), `turns[]` each with its `requests[]`, `unturned[]` (side calls, own calls, count_tokens, failures), `tool_calls`, `reflection_runs`, `events`. Each request: timeline columns and its meta, `context_status`, `cost` / `cost_reported` / `cost_unknown_reason`, `cache_break`, `context_items[]` (with `memory_title`, `memory_state`, `memory_deleted`), `error` (its error event).
- `requests/:id`: the same request plus `delta`, `request_body` / `response_body` as `{ text, truncated, length }` cut at 1 MiB, `events`, `tool_calls`; `?full=1`: `{"request":…,"response":…}` as an attachment `<id>.json`.
- `memories/:id`: `memory` (no embedding blob; `has_embedding`, `source`), `deleted`, `chain`, `audit` (with source and parsed before/after), `decisions`, `source_conversation`, `injected`, `below_floor`. A deleted memory with audit rows answers 200 with `memory: null, deleted: true`.
- `cost`: `groups[{ key, agent, side, overhead, unknown_rows, total, reported, priced }]` and `unknown[{ request_id, at, model, reason: no_price | null_usage | error }]` (first 200).
- `settings`: config with `key` / `token` booleans only, engine runs, every table's rows, `storage`, `dashboard_api_ms_p95`; with `?sizes=1` also each table's bytes (`dbstat`, when compiled in), else `bytes: null`.
- `requests/:id/forwarded` (3b): the rebuilt body as JSON (`eval.md`); 404 for an unknown request, 409 with the reason when it cannot be rebuilt (`store_bodies` not full, an embedding row, a catalog change).
- `memories/preview?q&project` (3b): `{ items }`, the request path's hits then up to 8 below-floor rows, each with `injected` (false below the floor) and `has_embedding` instead of the vector; 504 when the search misses the 300 ms budget.
- `eval/runs/:id` (3b): a `memory_baseline` result without a verdict shows `detail: { label, model, a, b }` only; the two arm rows themselves are blind until then in every timeline and in `requests/:id` (no body, usage, cost, duration; `hidden` names why), and their `forwarded` is 409 (review round 1).

## 3. Decisions not in the plan, and why

- **`http.ts` writes `data_dir/dashboard.token`**, not `cli.ts`: the token is one-time, so after each exchange the dashboard itself mints the next one and rewrites the file; `commons dashboard` therefore always prints a usable link while serve runs. `cli.ts` only prints.
- **`spentToday` and `checkSpend` take an optional trailing `now`** (pinned without it): the time-zone test needs a fixed clock. Callers omit it.
- **"Dashboard action" rows are `origin = 'commons'` with a purpose starting `dashboard.` or in `cv_dashboard`**: the plan says "purpose prefix or conversation cv_dashboard" without the prefix; Stage 3b writes its own calls that way (§6).
- **Metrics and lists price from the run snapshot only** (`SNAPSHOT_ONLY`): `METRICS` and `spentToday` have no catalog parameter. Every request has a run since M6 (legacy rows the legacy run, whose snapshot `backfill` filled), so only a model missing from its run's snapshot is unknown, as in `commons cost`.
- **GET never writes state; it does write timing events.** The "GET never writes" test counts every table except `events` of kind `dashboard.*`.
- **Static files are free; the API needs the session.** The shell (Stage 4) holds no data, and the token exchange lands on it.
- **`models` gained `range`/`tz`** (default 30 days) for its latency and error figures.
- **Every list and metric reads `requests` through a covering index** (review round 1, schema v2, evidence.md): `requests_window` for time windows, `requests_conversation` for one conversation; the only other reads are single rows by id for columns stored before the bodies (flags, memory injections) and the details that read bodies (`requests/:id`, the export's delta, a reflection run's own calls). Where SQLite would otherwise pick a non-covering index, the query says so: `+r.origin` in `spentToday`, `indexed by requests_conversation` for tool calls and stale turns, ORDER BY and the `origin` filter done in JS for compare groups and models. The context status is `request_meta.context_status`; timelines no longer carry `delta_kind` (the delta is in `requests/:id`).
- **A path parameter with bad percent-encoding is 400** (`the path is not valid percent-encoding`) with the usual headers; the token file is `chmod 0600` on every write, not only on creation.
- **Overview profiles:** `agent` and every configured client profile are present even with no rows; an open flag on a request counts for that request's profile (a side call in `cv_side` is its own profile's), on a turn or conversation for the conversation's (`profileSql`).
- **A request's typed error comes from its `error` event** (`events.request_id`), not `error_json`: the server logs every forward error after the write with the row's id (stage 1a), and `error_json` is a column after the bodies.
- **Profile of a row** = `request_meta.profile`, else its conversation's, else `commons` for `cv_commons`, else `agent` (D1, and the carried note on `cv_side`: per request, never the conversation's first writer).
- **The baseline sample** draws from turn-starting requests with an injected memory dated **before** the current ISO week (UTC), ranked by `sha256(<YYYY-Www>|<request id>)`: random across requests, identical all week, and not moved by this week's traffic.
- **`conversations` filters:** `model` = a request served by it; `from`/`to` against `last_at`/`first_at` (overlap); `q` = a `LIKE` over masked turn prompts (`%` and `_` literal); `has_flag` = an open annotation on the conversation, one of its requests or turns; `min_cost` is decided after pricing, so the scan continues in batches of 200 until a page is full.
- **`memories?source`** is the source of the memory's first audit row; pre-M6 memories have none.
- **`test/helpers/mock-upstream.ts`** gained `uiDir` (mount the dashboard as serve does) and returns `port`, `config`, `dashboard`; no existing test changed.

Stage 3b:
- **Spend cap, unpriced calls (carried point): refused, never counted as $0.** Every spending action sums an estimate per call before any call (`spendRefusal`); a completion on a model without an `in` and `out` price has no estimate, so the action is refused (409 `no price for <model>: …`). Embeddings are the exception: embedding models are seldom in the catalog, and a 2,000-character query costs well under $0.0001 at any current price, so an unpriced one is estimated at `EMBED_BOUND_USD` ($0.001) and `spentToday` counts each unpriced embedding row at that bound. A failed call (usage dropped by design) still adds $0 (§5). Estimates are conservative on input (3 characters per token, the whole body) and take the full output budget: the body's `max_tokens` (else 4,096), judge 1,024, reflection 2,048 × 2 attempts; a save is 3 judge calls (save.ts asks about at most 3 candidates) and one embedding; a reflection run adds `max_memories_per_pass` saves; an eval sums its cases up front.
- **How dashboard calls are counted:** `OwnCallDeps.purposePrefix` (new, optional) prefixes a call's purpose. Calls in `cv_dashboard` (add, correct, preview, the eval's preview embeddings) keep their purpose (`embedding` as §9.4 writes it, `judge`); calls in a client conversation (compare, the eval's arms and compare, reflection run and dry run) are `dashboard.<purpose>` (`dashboard.compare`, `dashboard.eval`, `dashboard.reflection`, `dashboard.judge`, `dashboard.embedding`). For reflection, `serve` builds a second `WorkerDeps` with the prefix (`workerDeps(…, DASHBOARD_PURPOSE)` in `cli.ts`) and passes that one as `DashboardDeps.worker`; the background worker keeps the plain one. `CompareDeps.purposePrefix` does the same for `runCompare`, and `send` takes purpose `eval`.
- **`GET memories/preview` writes an own-call row** when an embedder is configured (§9.4 records the preview's embedding): the one GET that writes, besides timing events. The "GET never writes" security test runs it without an embedder (keyword search, no row).
- **Status codes:** store refusals keep the store's message (`… not found` 404, others 409); a spend refusal is 409 (the UI shows the reason); a model call failing inside reflection 502 with its code; the preview missing the 300 ms budget 504.
- **`compare` checks M5's format rule before the spend cap** (review round 1), so a mismatch is reported as such even when the cap would refuse too.
- **`POST eval` needs memory enabled** (it takes the reflection deps from `DashboardDeps.worker`), also for a selection of compare labels only; 409 otherwise.
- **`settings` table sizes only with `?sizes=1`** (carried point): `dbstat` walks every page (1.8 s at 600 MB), so a Settings load reads row counts only and the page asks for sizes on demand.
- **The two read routes stage 3a left** (`requests/:id/forwarded`, `memories/preview`) are in `readRoutes`; `test/dashboard-security.test.ts` and `test/dashboard-api.test.ts` were edited for them (the forwarded route's seeded id, the preview's `q`), and the security test's empty POST now gets 400 from the route's validation where it got 404.

## 4. How to test

```bash
npm test
```

Stage 3b: `Test Files  33 passed (33)`, `Tests  542 passed (542)` (524 after 3a: Task 14 adds 3 rebuild and 2 context tests, Task 15 adds 8 action tests, 3 eval tests and the schema v3 test, Task 16 the plan test "every metric and list query plan uses an index and no body column (small seed)"). Stage 3a: `Test Files  30 passed (30)` and `Tests  524 passed (524)` (491 before stage 3a: Task 11 adds 7 security tests and 1 cli test, Task 12 adds 7 API tests, Task 13 adds 14 metrics tests; review round 1 adds the EXPLAIN test, the overview profiles test, the warning-window test and the schema v2 migration test). `npm run typecheck` and `npm run check` print nothing after their header; `node -e "import('./src/dashboard/http.ts')"` (and `spend`, `api`, `queries`, `metrics`) prints nothing. The security tests speak raw HTTP (`node:http`), since `fetch` normalises `../` and refuses a custom Host. `seed(db, scale)` builds a coherent history in a few hundred ms at the tests' scale.

### Bench (`npm run bench:dashboard`, Task 16)

```bash
npm run bench:dashboard                                  # §11.1 scale; seeding takes ~3 min and 2.2 GB
npm run bench:dashboard -- --small                       # 2,000 requests: a quick check
npm run bench:dashboard -- --keep <file>                 # seed into <file> once, reuse it on later runs
```

It seeds `seed()` into a temporary file database, times every route over HTTP (cold, then p95 of 20 calls; 3 calls for a route whose cold call is over 1 s), runs `EXPLAIN QUERY PLAN` on every list and metric statement (`test/helpers/plans.ts`: no body column, every `requests` read through a covering index or one row by id), and replays the claude-code fixture with and without Overview (30 d) refreshed in a loop. It exits 1 on a plan violation or a `commons_ms` p95 rise over 20 ms. Author's machine (Windows 11, Node 24.20), 2026-10-22.

**§11.1 scale (100,000 requests, 10,000 large bodies, 2.19 GB): over budget, the run did not complete.** Cold calls of the last full run (the earlier two agree within run-to-run noise: Overview 30 d 6.5–9.6 s, Inbox 62–101 s):

| route | cold ms | budget ms | |
|---|---:|---:|---|
| `/overview?range=1d` | 1,580 | 300 | **over** |
| `/overview?range=7d` | 3,078 | 300 | **over** |
| `/overview?range=30d` | 8,153 | 300 | **over** |
| `/inbox` | 66,235 | 150 | **over** |
| `/conversations` | 358 | 150 | **over** |
| `/conversations?min_cost=0.01` | 223 | 150 | **over** |
| `/conversations/cv_seed_1` | 1,109 | 150 | **over** |
| `/requests/rq_seed_5` (a 200 KB body) | 261 | 150 | **over** |
| `/requests/rq_seed_5/forwarded` | 20 | 150 | ok |
| `/memories` | 237 | 150 | **over** |
| `/memories?q=memory` | 27 | 150 | ok |
| `/memories/mem_seed_1` | 47 | 150 | ok |
| `/memories/preview?q=memory` | 48 | 150 | ok |
| `/reflection/runs` | 14 | 150 | ok |
| `/reflection/runs/ref_seed_0` | 239 | 150 | **over** |
| `/cost` | 5,018 | 150 | **over** |
| `/cost?group=model&range=30d` | 15,714 | 150 | **over** |
| `/models` | 5,969 | 150 | **over** |
| `/compare/groups/cg_seed_0` | 1,729 | 150 | **over** |
| `/errors` | 3,107 | 150 | **over** |
| `/annotations` | 16 | 150 | ok |
| `/eval/runs` | 9 | 150 | ok |
| `/eval/runs/ev_run_seed` | 13 | 150 | ok |
| `/settings` (no `?sizes=1`) | 2,827 | 150 | **over** |
| `/metrics` (7 d, all 33) | 39,714 | 150 | **over** |
| `/metrics?range=30d&group=profile` | > 300,000 | 150 | **over**: Node's 300 s request timeout closed it; the bench stopped there |

So at this scale the p95 column, the plan check and the request-path load check did not run (the manager stopped further full runs). They passed at `--small` scale (2,000 requests): 95 statements, 27 reads of `requests`, 0 plan violations; `commons_ms` p95 8 ms unloaded, 2 ms with Overview refreshed 80 times; every route's p95 within budget, the cold `/inbox` (246 ms) and `/metrics?range=30d&group=profile` (1,623 ms) over. The query plans are the same at both scales (no `ANALYZE`, so SQLite's choice does not depend on row counts), and the plan test holds them in `npm test`.

**Why, and the fix proposed (not built; a plan decision).** Plans are covering, so body size is not the cause; volume is: every window route reads all of its rows (`windowRows`: 100,000 rows over 30 d with five joins) and prices and groups them in JS per call, and each of the 33 metrics runs its own window query, so `metrics` and `inbox` (every metric's warning) do it 33 times, and `group=…` again per key. Because the dashboard runs on serve's event loop, an 8 s Overview stalls the gateway for 8 s: the 20 ms load check would fail at this scale. In order of effect:
1. **Daily rollups:** a table of per-day sums (requests, tokens, priced cost, errors, context statuses, timing histograms) keyed by day × profile × model × engine version × project, written incrementally by `RecordStore.write` (or rebuilt lazily for days not yet rolled up). Overview, cost, models, errors and most metrics then read ≤ 30 × keys rows instead of 100,000. Percentiles need the histograms.
2. **Read the window once per call:** one `windowRows` shared by every metric of a `metrics`/`inbox` call, instead of one query per metric; and the Inbox's warnings computed in the background every few minutes, served from memory.
3. **Dashboard reads off the request path:** run the read API on a `worker_threads` read-only connection (WAL allows it), so a slow query never blocks a client request.
4. Small ones: an index on `requests(compare_group)` (a covering scan of 100,000 entries today), `settings` row counts from a cached `count(*)` (2.8 s now), `conversations/:id` timelines paged.

## 5. Known limits

- **Volume, not body size, is what is slow** at §11.1 scale (§4): body size no longer matters (covering indexes); what remains is conversations' cost priced in JS per page, `stale_open_turns` and the baseline pool over all turns, Overview computing per-profile figures from every row of its window, and `metrics` / `inbox` running every metric's own query on a cold cache.
- **The dashboard shares serve's event loop:** a synchronous query blocks the gateway while it runs. At §11.1 scale an Overview (30 d) blocks it for about 8 s (§4, with the proposed fix).
- **A failed dashboard call counts $0** toward the cap: its usage is dropped by design. A provider that bills a timed-out call is undercounted.
- **Estimates are not costs:** an action that passes the cap with its estimate can still end a few cents over it (cached prompts make the real cost lower than the estimate in practice).
- **The session lives in memory**: a restart of serve ends every session; the token file left by a stopped serve is stale (its link answers 401).
- **Timing events are capped like every event** (100 per code per hour per run): a busy route's later calls in an hour are counted in `events.capped` only, so `dashboard_api_ms_p95` samples the first 100.
- **`requests/:id` cuts at 1 MiB of UTF-8** ending on a character boundary (`length` is the whole body in bytes); JSON escaping can still make the answer a little larger.
- **`settings.tables[].bytes`** needs SQLite's `dbstat` and `?sizes=1`; without them only row counts show. The table counts are `count(*)` scans.
- **Conversation `from`/`to` dates are UTC days**; the UI sends instants for a local day.
- **Error codes without events**: pre-M6 failed rows have no error event, so their `error` is null and their owner `unknown`.
- **A long action holds its HTTP request open** (a reflection run, an eval of many cases): there is no job queue; the page waits for the answer.

## 6. What the next stage needs to know

- **Stage 4 (UI):** the session is the cookie; every API path is `/_commons/api/v1/<route>`; lists page with `next`; errors are `{ error: "<field>: <why>" }`; costs are `null` when unknown (show "unknown", §7.2). Recorded text in every answer is the stored masked text and must render as text. A POST needs `Content-Type: application/json` and the page's own Origin (the browser sends it for `fetch` with a JSON body).
- **Stage 5 (Memory):** add, correct, move, delete and restore are the POSTs of §2; show a 409's `error` as is (it names the live memory for a correction of an old value). `GET memories/preview?q&project` answers what the request path would inject (`injected`) and what fell below the floor.
- **Stage 6 (Reflection, Annotations & eval, Settings):** a spending action can answer 409 with the cap or a missing price: show the reason, nothing ran. `POST eval` then `GET eval/runs/:id`; the blind `memory_baseline` view and the verdict body are in `eval.md` §6. Settings asks `settings?sizes=1` only on request.
- `DashboardDeps` is unchanged from the plan; `ServerDeps` too. `DashboardDeps.worker` is now the dashboard's own prefixed `WorkerDeps` (§3).
