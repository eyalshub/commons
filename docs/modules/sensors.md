# Module notes: memory pipeline sensors (memory Stage 1c)

Files: `src/dashboard/sensors.ts`; read by `src/dashboard/metrics.ts` (five metrics), `src/dashboard/api.ts` (`GET /sensors`), `src/memory/worker.ts` (the log line and the `sensor` event, Task 7) and the dashboard (`ui/app.js` banner, `ui/pages/overview.js` "Memory pipeline" row, Task 7). Tests: `test/sensors.test.ts`, `GET /sensors returns today and alerts` in `test/dashboard-api.test.ts`, the two sensor tests in `test/worker.test.ts`. Spec: `docs/memory/stage-1-sensors-design.md` §5; plan: `docs/memory/stage-1-sensors-plan.md` Tasks 6 and 7.

## 1. What it does

It counts whether the memory pipeline runs: five counters per local day, and two alerts over the last 24 hours that fire when a stage that should run does not. Every number comes from tables that already exist. There is no new column and no body read: `requests` is read only through `requests_window`, a covering index.

| Counter | Source (window `[fromIso, toIso)`) |
|---|---|
| `turns_detected` | turns whose first request (`requests.seq = turns.started_seq`) is in the window (turns have no time of their own) |
| `reflections_run` | `reflection_runs` rows by `at` |
| `candidates_extracted` | `sum(reflection_runs.memories_returned)` of those rows |
| `candidates_admitted` | `save_decisions` with outcome `created` or `updated`, by `at` |
| `embed_success_rate` | `requests` with `endpoint = 'embeddings'` (every embedding call: request path, save, maintenance, preview): `request_meta.ok` / all; null with none |

| Alert | Fires when (24 h before `now`) | Not when |
|---|---|---|
| `sensor.no_turns` | ≥ 5 client chat requests (`origin client`, `purpose` null, endpoint `messages` or `chat_completions`) and 0 turns opened | fewer requests (a quiet day); side calls, `count_tokens` and own calls never count |
| `sensor.embed_failing` | ≥ 10 embedding calls and ok / calls < 0.9 | fewer calls; exactly 90% |

The `embed_failing` message names the most common error code of the window's `commons.embed_failed` events (`json.cause`, written by `embed` in `src/llm.ts` since this stage), so a dead key (`upstream.http_401`) is told apart from a slow provider (`upstream.timeout`). An event written before the field, or none, reads `unknown`.

**Where the alerts show (Task 7).** The dashboard shell fetches `GET /sensors` on load and on every hash change and shows a banner above every page while an alert is open: "Memory pipeline", each alert's message, a link to Overview; nothing when none. Overview shows today's five counters as "Memory pipeline (today)". In `serve`, the worker runs `sensorAlerts` 5 minutes after start and after every hourly maintenance pass; per open alert it writes one log line `{ code, owner: "commons", retry: "never", message }` (stderr, so `serve.log`) and one `events` row `kind: "sensor"`, `code` = the alert code.

## 2. What it exports, and who uses it

- `type SensorCounters = { turns_detected; reflections_run; candidates_extracted; candidates_admitted; embed_success_rate: number | null }`; `type SensorAlert = { code: "sensor.no_turns" | "sensor.embed_failing"; message }`.
- `sensorCounters(db, day, tz): SensorCounters`: the counters for local `day` in `tz` (`dayStart` from `spend.ts`, DST-correct). `GET /sensors` passes today in `config.timezone`.
- `sensorAlerts(db, now): SensorAlert[]`: the open alerts, `no_turns` first. `GET /sensors` passes `new Date()`.
- `sensorCounts(db, fromIso, toIso): SensorCounts`: the raw counts both build on (also `chat_requests`, `embed_calls`, `embed_ok`), and `countersOf(counts)`. `metrics.ts` reads `sensorCounts` once per window through `share` (one row source for the five metrics, so the query counter test sees one read per window).
- `NO_TURNS_MIN_REQUESTS = 5`, `EMBED_MIN_CALLS = 10`, `EMBED_MIN_SUCCESS = 0.9`: the plan's thresholds, constants (not `dashboard.thresholds`).
- `GET /_commons/api/v1/sensors` → `{ today: SensorCounters, alerts: SensorAlert[] }` (`api.ts`).

## 3. Decisions not in the plan, and why

- **`embed`'s log line gains `cause`** (the user's choice, 2026-11-26): the manager asked that `embed_failing` name the most common error code. That code was stored only in `requests.error_json`, which the dashboard's plan test treats as a body column and bans from every GET route. One field in `commons.embed_failed` (`src/llm.ts`, outside the task's files, approved) puts it in the event's `json`, which `events_code_at` reaches.
- **The five metrics are n/a only with nothing to count**: `metrics.test.ts` requires every metric to be n/a on an empty database. A counter is n/a ("no client chat requests in range") when the range holds no client chat request and its own count is 0; with chat requests, 0 is a value (the alert's case). `embed_success_rate` is n/a with no embedding call. Grouped (`group=…`), the counts have no keys, so the groups are empty.
- **Chat requests are `messages` and `chat_completions`**: the two client chat endpoints. `count_tokens` and `embeddings` sent by a client are not a question asked.
- **No sensor check on the start pass** (Task 7): maintenance runs at start, but the first check waits the 5 minutes the spec names, so a restart does not repeat the hour's alerts at once; every later maintenance pass is followed by a check. `now` is the worker's `reflect.now()`.
- **An alert in `serve` is three records, by the existing pattern**: the worker's typed log line goes through `cli.ts`'s `lineLog`, which writes it to stderr and an `events` row of kind `error` (as `memory.promote_failed` beside `maintenance.failed`, evidence.md); the worker adds the `sensor` row. The Errors page therefore lists each alert under its `sensor.*` code. Count one kind, never both.
- **`EventKind` gains `sensor`** (`src/events.ts`, outside the task's files): the plan's events row needs the kind in the union.
- **The 24 h window ends at `now`, not at a local midnight**: the spec says "last 24 h"; the counters (per local day) and the alerts can therefore disagree near midnight.

## 4. How to test

```bash
npx vitest run test/sensors.test.ts test/metrics.test.ts test/dashboard-api.test.ts
```

`test/sensors.test.ts` (6) seeds rows by SQL on `openDb(":memory:")`: the five counters over a local day in Asia/Jerusalem with rows on both edges (and the five metrics equal to them), `no_turns` at the fifth chat request and gone with one turn, a quiet day (3 requests), side calls, `count_tokens` and own calls not counting, `embed_failing` at 10 calls / 8 ok and not at 9 calls, naming `upstream.http_401` over `upstream.timeout` (and older events left out), 90% exactly not failing, `unknown` with no cause. `dashboard-api.test.ts` checks the route on an empty database and with five client requests and no turn; its plan test covers the new route's SQL. `test/worker.test.ts` (fake timers): "the maintenance pass logs and records each open alert" (nothing at the start pass, both alerts at 5 minutes, again after the next hourly pass) and "no alert, no line".

Seen in a browser (Task 7, 2026-11-26): a separate `serve` on port 4917 with its own `data_dir` in a temporary folder and a seeded database (5 client chat requests, no turn; 10 embedding calls, 5 ok, failures `upstream.http_401` ×2 and `upstream.timeout` ×1), opened in headless Edge. Overview and Errors both showed the banner with the two messages ("No turn opened in the last 24 h for 5 client chat requests…", "Embeddings failing: 5 of 10 calls ok in the last 24 h (50%); most common error upstream.http_401.") and the links; Overview's "Memory pipeline (today)" read 0, 0, 0, 0, 50.0%.

## 5. Known limits

- **`embed_success_rate` mixes every embedding caller.** A dashboard preview or a maintenance re-embed counts beside the request path. `embed_timeout_rate` (metrics.md) remains the request path's own number.
- **A failed call with no event leaves the cause `unknown`**: only `serve` (and the CLI commands that log through the events sink) writes events.
- **`no_turns` cannot see a client that sends no user message.** It counts requests, not people.
- **The banner is not re-fetched while a page sits open**: only on load and on a route change (the page's own data polls every 10 s; the banner does not).
- **The counts are evaluated on read, and two of them scan**: `GET /sensors` runs the five count queries of `sensorCounts` twice on every call, once for today and once for the last 24 h, plus the cause query when `embed_failing` fires. There is no cache. The `requests` reads go through `requests_window`, a covering index the plan test pins, and the cause query through `events_code_at`. `reflection_runs` and `save_decisions` have no index on `at` (`src/db.ts`), so those two reads scan their whole tables on every call. That is acceptable at today's size, a few hundred rows each. When either table passes about 50,000 rows, add an index on `at` (a schema migration in `src/db.ts`), or cache the answer as `metric()` does.

## 6. What the next stage needs to know

- **Stage 2 adds `sensor.no_reflection` and `sensor.nothing_admitted`** (spec §6, moved out of Stage 1) next to these two, with the admission counters they watch. Add each one to `SensorAlert["code"]` and `sensorAlerts`. The banner, the worker's log line and the `sensor` event pick up any new code with no other change.
- **The thresholds are constants in `sensors.ts`** (`NO_TURNS_MIN_REQUESTS`, `EMBED_MIN_CALLS`, `EMBED_MIN_SUCCESS`), not `dashboard.thresholds` in `commons.yaml`. Making them configurable is a config change (`src/config.ts`) and belongs to whichever stage needs it.
- **Each alert in `serve` writes two `events` rows**: kind `sensor`, from the worker, and kind `error` with the same `sensor.*` code, from the log sink (`lineLog` in `cli.ts`). Anything that counts alerts must count one kind only. Use `sensor`, the one the worker writes on purpose.
- **The first check runs 5 minutes after start** (`SENSORS_AFTER_START_MS`), then after every hourly maintenance pass, never on the start pass. A test or measurement right after a restart sees no alert for 5 minutes even when one is due. `GET /sensors` reads the alerts at any time.
- **The banner reads `GET /sensors` on load and on every route change only.** An alert that opens while a page stays open shows at the next navigation.
