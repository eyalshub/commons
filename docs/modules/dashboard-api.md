# Module notes: dashboard HTTP, read API and spend cap (M6 stage 3a)

Files: `src/dashboard/http.ts`, `src/dashboard/spend.ts`, `src/dashboard/api.ts`, `src/dashboard/queries.ts`; the mount in `src/server.ts`; `serve` and the new `dashboard` command in `src/cli.ts`. Tests: `test/dashboard-security.test.ts` (7), `test/dashboard-api.test.ts` (7), one appended to `test/cli.test.ts`; helpers `test/helpers/seed.ts` (new), `test/helpers/mock-upstream.ts` (`uiDir` option). Plan: Tasks 11–12 of `docs/superpowers/plans/2026-10-22-m6-evidence-chat-dashboard.md`; M6 spec §7.2, §9.2, §10, §11.2, §11.3, §13 step 2. Metrics: `metrics.md`.

## 1. What it does

`commons serve` mounts the dashboard under `/_commons/` on its 127.0.0.1 listener: Host pinned to `127.0.0.1:<port>` / `localhost:<port>`, a one-time token traded for an in-memory session cookie, writes only as JSON from the dashboard's own origin, the §10.5 headers on every response, static files from `ui/`.
`/_commons/api/v1/` answers every GET of §9.2 (except the two Task 14 needs) from the evidence tables, validated with zod, lists by `(at, id)` cursor, never reading a body column outside `requests/:id` and the export.
`spend.ts` holds the daily spend cap (D5) and the day arithmetic in a time zone that the API and metrics share.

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
- `spentToday(db, timeZone, now?): number`: Σ known cost of `origin = 'commons'` rows dated today in `timeZone` whose purpose starts with `DASHBOARD_PURPOSE` (`"dashboard."`) or whose conversation is `DASHBOARD_CONVERSATION` (`"cv_dashboard"`); priced from each row's run snapshot, unknown cost adds nothing.
- `checkSpend(db, config, estimateUsd, now?)`: `{ ok: true }` while `spent + estimate ≤ dashboard.daily_spend_cap_usd`, else `{ ok: false, spent, cap }`; the day follows `config.timezone`.
- Shared: `SNAPSHOT_ONLY` (an empty `Catalog`: `priceRequests` then prices only from `price_json`), `PRICED_COLUMNS` / `PRICED_JOINS` (the columns pricing needs, no body), `addDays(date, n)`, `dayStart(date, tz)` (the UTC instant a local date begins, DST-correct).

From `src/dashboard/api.ts`:
- `type Route = { method, path, handle(params, query, body): unknown }` (as pinned; `handle` may return a promise, `http.ts` awaits it); `ApiError(status, message)`; `Download(body, contentType, filename?)`.
- `readRoutes(deps): Route[]`: `overview?range=1d|7d|30d&tz`, `inbox`, `conversations?client&profile&project&model&from&to&has_error&has_flag&min_cost&q&cursor&limit`, `conversations/:id`, `requests/:id[?full=1]`, `memories?project&global&unassigned&state&kind&source&q&cursor&limit`, `memories/:id`, `reflection/runs?failure&cursor&limit`, `reflection/runs/:id`, `cost?range&tz&group=day|model|provider|profile|project|purpose`, `models?range&tz`, `compare/groups/:id`, `errors?range&tz`, `annotations?status&label&target_kind&cursor&limit`, `annotations/export.jsonl?status&label`, `eval/runs`, `eval/runs/:id`, `settings`, and (Task 13) `metrics?names&range&tz&group`. Query parameters: `tz` an IANA zone (default UTC), `range` default `7d` (`models` 30d), `limit` 1..200 (default 50), flags `0|1|true|false`, `from`/`to` a `YYYY-MM-DD` (UTC day; `to` includes it) or an ISO instant, `cursor` only as returned. A failure is 400 `<field>: <zod message>`.
- Lists answer `{ items, next }`, `next` = base64url of `<at>|<id>` of the last item (`null` on the last page), ordered `at desc, id desc` (conversations by `last_at`, memories by `updated_at`, annotations by `created_at`, runs by `at`).

From `src/dashboard/queries.ts` (the SQL; used by `api.ts` and `metrics.ts`): `PROFILE_SQL`, `ROW_JOINS`, `TURN_START_JOIN`, `Window`, `windowOf(from, to, tz)`, `rangeWindow(range, tz, now?)`, `percentile(values, p)` (nearest rank), `promptSize`, `isCacheBreak(prev, cur)`, `encodeCursor` / `decodeCursor`, `costOf(rows)`, `windowRows`, `turnStarts`, `isoWeek(now?)`, `baselineSample(db, now?)`, and one function per route (`overview`, `inbox`, `listConversations`, `conversationDetail`, `requestDetail`, `requestBodies`, `listMemories`, `memoryDetail`, `listReflectionRuns`, `reflectionRunDetail`, `cost`, `models`, `compareGroup`, `errors`, `listAnnotations`, `exportAnnotations`, `evalRuns`, `evalRun`, `storage`, `settings`).

What the main answers hold:
- `overview`: `spend { agent, side, overhead, unknown_rows }`; `profiles[<profile>] = { requests, turns, cost, context: { ok, cached, empty, timeout, error, skipped }, open_flags }` (D1: `agent`, `librechat`, `openwebui` side by side, plus `commons` for `cv_commons` own calls); `top_conversations` (10 by cost); `inbox_count`; `storage`.
- `inbox`: `unassigned`, `open_annotations`, `new_error_codes` (first seen this ISO week), `ui_memory` (conversations with `ui_memory` requests this week), `parked` (`last_failure = 'save'`), `baseline_sample`, and from Task 13 `threshold_breaches` (every metric warning over 7 days at the configured thresholds) and `conversation_splits` (the pairs).
- `conversations/:id`: `conversation` (row + meta), `turns[]` each with its `requests[]`, `unturned[]` (side calls, own calls, count_tokens, failures), `tool_calls`, `reflection_runs`, `events`. Each request: timeline columns and its meta, `delta_kind`, `context_status`, `cost` / `cost_reported` / `cost_unknown_reason`, `cache_break`, `context_items[]` (with `memory_title`, `memory_state`, `memory_deleted`), `error` (its error event).
- `requests/:id`: the same request plus `delta`, `request_body` / `response_body` as `{ text, truncated, length }` cut at 1 MiB, `events`, `tool_calls`; `?full=1`: `{"request":…,"response":…}` as an attachment `<id>.json`.
- `memories/:id`: `memory` (no embedding blob; `has_embedding`, `source`), `deleted`, `chain`, `audit` (with source and parsed before/after), `decisions`, `source_conversation`, `injected`, `below_floor`. A deleted memory with audit rows answers 200 with `memory: null, deleted: true`.
- `cost`: `groups[{ key, agent, side, overhead, unknown_rows, total, reported, priced }]` and `unknown[{ request_id, at, model, reason: no_price | null_usage | error }]` (first 200).
- `settings`: config with `key` / `token` booleans only, engine runs, every table's rows (and bytes when `dbstat` exists), `storage`, `dashboard_api_ms_p95`.

## 3. Decisions not in the plan, and why

- **`http.ts` writes `data_dir/dashboard.token`**, not `cli.ts`: the token is one-time, so after each exchange the dashboard itself mints the next one and rewrites the file; `commons dashboard` therefore always prints a usable link while serve runs. `cli.ts` only prints.
- **`spentToday` and `checkSpend` take an optional trailing `now`** (pinned without it): the time-zone test needs a fixed clock. Callers omit it.
- **"Dashboard action" rows are `origin = 'commons'` with a purpose starting `dashboard.` or in `cv_dashboard`**: the plan says "purpose prefix or conversation cv_dashboard" without the prefix; Stage 3b writes its own calls that way (§6).
- **Metrics and lists price from the run snapshot only** (`SNAPSHOT_ONLY`): `METRICS` and `spentToday` have no catalog parameter. Every request has a run since M6 (legacy rows the legacy run, whose snapshot `backfill` filled), so only a model missing from its run's snapshot is unknown, as in `commons cost`.
- **GET never writes state; it does write timing events.** The "GET never writes" test counts every table except `events` of kind `dashboard.*`.
- **Static files are free; the API needs the session.** The shell (Stage 4) holds no data, and the token exchange lands on it.
- **Two GETs of §9.2 wait for Task 14:** `requests/:id/forwarded` (needs `rebuildForwarded`) and `memories/preview` (needs `previewSearch`); everything else of §9.2 is here. `models` gained `range`/`tz` (default 30 days) for its latency and error figures.
- **Every list and metric reads `requests` through a covering index** (review round 1, schema v2, evidence.md): `requests_window` for time windows, `requests_conversation` for one conversation; the only other reads are single rows by id for columns stored before the bodies (flags, memory injections) and the details that read bodies (`requests/:id`, the export's delta, a reflection run's own calls). Where SQLite would otherwise pick a non-covering index, the query says so: `+r.origin` in `spentToday`, `indexed by requests_conversation` for tool calls and stale turns, ORDER BY and the `origin` filter done in JS for compare groups and models. The context status is `request_meta.context_status`; timelines no longer carry `delta_kind` (the delta is in `requests/:id`).
- **A path parameter with bad percent-encoding is 400** (`the path is not valid percent-encoding`) with the usual headers; the token file is `chmod 0600` on every write, not only on creation.
- **Overview profiles:** `agent` and every configured client profile are present even with no rows; an open flag on a request counts for that request's profile (a side call in `cv_side` is its own profile's), on a turn or conversation for the conversation's (`profileSql`).
- **A request's typed error comes from its `error` event** (`events.request_id`), not `error_json`: the server logs every forward error after the write with the row's id (stage 1a), and `error_json` is a column after the bodies.
- **Profile of a row** = `request_meta.profile`, else its conversation's, else `commons` for `cv_commons`, else `agent` (D1, and the carried note on `cv_side`: per request, never the conversation's first writer).
- **The baseline sample** draws from turn-starting requests with an injected memory dated **before** the current ISO week (UTC), ranked by `sha256(<YYYY-Www>|<request id>)`: random across requests, identical all week, and not moved by this week's traffic.
- **`conversations` filters:** `model` = a request served by it; `from`/`to` against `last_at`/`first_at` (overlap); `q` = a `LIKE` over masked turn prompts (`%` and `_` literal); `has_flag` = an open annotation on the conversation, one of its requests or turns; `min_cost` is decided after pricing, so the scan continues in batches of 200 until a page is full.
- **`memories?source`** is the source of the memory's first audit row; pre-M6 memories have none.
- **`test/helpers/mock-upstream.ts`** gained `uiDir` (mount the dashboard as serve does) and returns `port`, `config`, `dashboard`; no existing test changed.

## 4. How to test

```bash
npm test
```

Passing output ends with `Test Files  30 passed (30)` and `Tests  524 passed (524)` (491 before stage 3a: Task 11 adds 7 security tests and 1 cli test, Task 12 adds 7 API tests, Task 13 adds 14 metrics tests; review round 1 adds the EXPLAIN test, the overview profiles test, the warning-window test and the schema v2 migration test). `npm run typecheck` and `npm run check` print nothing after their header; `node -e "import('./src/dashboard/http.ts')"` (and `spend`, `api`, `queries`, `metrics`) prints nothing. The security tests speak raw HTTP (`node:http`), since `fetch` normalises `../` and refuses a custom Host. `seed(db, scale)` builds a coherent history in a few hundred ms at the tests' scale.

## 5. Known limits

- **Not yet measured against the §11.1 budgets** (the bench is Task 16). Body size no longer matters (covering indexes); what remains is volume: conversations' cost priced in JS per page, `stale_open_turns` and the baseline pool over all turns, and Overview computing per-profile figures from every row of its window.
- **The session lives in memory**: a restart of serve ends every session; the token file left by a stopped serve is stale (its link answers 401).
- **Timing events are capped like every event** (100 per code per hour per run): a busy route's later calls in an hour are counted in `events.capped` only, so `dashboard_api_ms_p95` samples the first 100.
- **`requests/:id` cuts at 1 MiB of UTF-8** ending on a character boundary (`length` is the whole body in bytes); JSON escaping can still make the answer a little larger.
- **`settings.tables[].bytes`** needs SQLite's `dbstat`; without it only row counts show. The table counts are `count(*)` scans.
- **Conversation `from`/`to` dates are UTC days**; the UI sends instants for a local day.
- **Error codes without events**: pre-M6 failed rows have no error event, so their `error` is null and their owner `unknown`.
- A POST route does not exist yet; POST passes the checks and gets 404.

## 6. What the next stage needs to know

- **Write routes (Task 15):** add a `writeRoutes(deps)` beside `readRoutes` and spread it into the list `createDashboard` compiles (`http.ts`, `compile(readRoutes(deps))`). The CSRF checks, the cookie, JSON body parsing (1 MiB limit, invalid JSON 400) and timing already apply to every POST. Throw `ApiError(409, message)` for a store refusal (`MemoryConflictError.liveId` names the live memory). Pass `source: "dashboard"` (correction: `correctMemory`) and `onDecision: (d) => writeDecision(deps.db, deps.runId, d)`.
- **Spending (Tasks 14–15):** call `checkSpend(deps.db, deps.config, estimate)` before any model call; record each own call with `purpose` `dashboard.<action>` (or in `cv_dashboard`, e.g. the preview's embedding) so `spentToday` counts it; refuse with the amount when `ok` is false.
- **Task 14** adds `GET requests/:id/forwarded` and `GET memories/preview` to `readRoutes`; the security test ("GET routes never change the db") and the API tests iterate over `readRoutes`, so give a new `:id` route its seeded id in the security test's `ids` map.
- **Bench (Task 16):** `seed(db, { requests: 100_000, bigBodies: 10_000, conversations: 5_000, memories: 10_000, audits: 50_000, contextItems: 200_000, events: 100_000 })` builds §11.1's scale in one transaction (big bodies 150–250 KB). The EXPLAIN test ("every list and metric query reads requests through a covering index …") already runs every route's and metric's SQL; extend it to the new routes. Schema v2 is taken (context status, covering indexes): Task 15's `annotations` label rebuild is **schema version 3**.
- **Stage 4 (UI):** the session is the cookie; every API path is `/_commons/api/v1/<route>`; lists page with `next`; errors are `{ error: "<field>: <why>" }`; costs are `null` when unknown (show "unknown", §7.2). Recorded text in every answer is the stored masked text and must render as text.
- `DashboardDeps` is unchanged from the plan.
