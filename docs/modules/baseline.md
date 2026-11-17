# Module notes: baseline (M10.6 Stage 3)

Files: `src/baseline.ts`, the `baseline` command in `src/cli.ts`, the `baselines` and `tools` routes in `src/dashboard/api.ts` (with `toolsReport` in `src/dashboard/metrics.ts`). Tests: `test/baseline.test.ts`, `test/cli.test.ts` (two), `test/dashboard-api.test.ts` (two). Plan: Tasks 8–10 of `docs/superpowers/plans/2026-11-17-m10.6-measurement-baseline.md`; spec §5 and the API part of §7.

## 1. What it does

`commons baseline` computes every `BASELINE_METRICS` value over a range with the dashboard's own `metric()` and writes one JSON file into `measure.baselines_dir`: numbers, model, tool and purpose names only.
`commons baseline diff <a> <b>` prints one row per metric with a, b, change and better / worse / same, from a per-metric direction table.
The dashboard reads the same files by name (`GET baselines`, `GET baselines/:name`) and gets the Tools page's numbers from `GET tools`.

## 2. What it exports, and who uses it

From `src/baseline.ts`:
- `BASELINE_METRICS: string[]`: the 18 metrics of spec §4 and `agent_spend_usd`, `side_spend_usd`, `overhead_spend_usd`, `cache_read_share`, `cache_breaks`, `error_rate`, `upstream_ttfb_ms_p50`, `upstream_ttfb_ms_p95` (26 in all).
- `type Baseline = { label, created_at, range: { from, to }, tz, engine: { version, git_sha, config_hash }[], counts: { requests, conversations, turns }, metrics: Record<string, MetricValue>, benchmark? }` (`benchmark` is filled by Task 16).
- `buildBaseline(db, range: Range, label, opts?: { thresholds?, measure?, now? }): Baseline`. `engine` = the distinct runs of the requests in range, by start time; `counts` = requests and distinct conversations in range, turns started in range. `opts` carries `config.dashboard.thresholds` and `config.measure`, so the `warn` flags and the measure-dependent values match the dashboard. A label that is not `[a-z0-9-]{1,40}` throws.
- `writeBaseline(dir, b): string`: `<dir>/<YYYY-MM-DD>-<label>.json` (the day `created_at` falls on in `b.tz`), pretty JSON, written with flag `wx`; an existing file throws `<path> exists: choose another label`. Creates `dir`.
- `DIRECTION: Record<string, "lower" | "higher" | "neutral">` (every `BASELINE_METRICS` name; only `cache_read_share` is higher, only `model_spend_share` neutral), `type DiffRow = { metric, a, b, change, verdict }`, `diffBaselines(a, b): DiffRow[]` (change = b − a; same when both are 0 or |change| < 1% of |a|; null on either side, or a metric missing from one file, is n/a; a neutral metric that moved is `changed`), `renderDiff(rows): string` (a column-aligned table, six significant digits).
- `BASELINE_NAME` (`^[0-9]{4}-[0-9]{2}-[0-9]{2}-[a-z0-9-]{1,40}\.json$`), `listBaselines(dir)` (`{ name, label, created_at, range }[]`, newest name first; a missing folder is `[]`, an unreadable file is left out), `readBaseline(dir, name): Baseline | null` (checks the name again; null when missing or not JSON).

CLI (`src/cli.ts`):
- `commons baseline --range 7d|30d|<from>..<to> --label <name> [--tz <zone>] [--config path]`: `tz` defaults to `config.timezone`; 7d / 30d end today in `tz`. Prints the file's path. Exit 2: missing `--range` or `--label`, a positional, a bad range or zone. Exit 1: no database, a bad label, an existing file.
- `commons baseline diff <a> <b>`: each argument is a path, or else a file name in `measure.baselines_dir`. Exit 0 with the table; 1 when a file cannot be read or parsed; 2 with the wrong number of arguments.

API (`src/dashboard/api.ts`, read routes, so behind the session like every GET):
- `GET baselines` → `{ items: listBaselines(measure.baselines_dir) }`.
- `GET baselines/:name` → the file; a name that fails `BASELINE_NAME` (a path, `../x.json`, upper case) is 400 before the disk is touched; a missing file is 404.
- `GET tools?range&tz` → `toolsReport(db, range, config.measure)`: `{ offered_mean, def_share, per_tool: [{ name, calls, result_chars_p95, error_rate, oversized }], unused: string[], oversized: [{ conversation_id, request_id, name, chars }] }`. The two means are the metrics' values (null when n/a); `per_tool` is ordered by calls, then name.

## 3. Decisions not in the plan, and why

- **`buildBaseline` takes an optional fourth argument** (`thresholds`, `measure`, `now`). Without it a baseline's `warn` flags and `oversized_tool_results` / `searches_per_turn_p95` would follow the defaults, not the user's `commons.yaml`. `now` makes the file name testable.
- **The label is checked in both functions**, so the CLI fails before computing and `writeBaseline` never builds a path from an unchecked label.
- **`diff` takes a path or a bare name**, so `commons baseline diff 2026-11-10-a.json 2026-11-17-b.json` works from the repo root.
- **The baseline file and tools logic are not in `queries.ts`** as Task 10 lists. `toolsReport` sits in `metrics.ts` beside the sources it reuses (`toolRows`, `offeredRows`): `metrics.ts` already imports `queries.ts`, so the reverse import would be a cycle. File reading sits in `baseline.ts` beside the name rule it shares with `writeBaseline`.
- **`oversized[].request_id` is the request that carried the result** (`result_request_id`), the row a link should open; `conversation_id` is the calling request's conversation (the same one).
- **The route-walking tests** (`dashboard-api.test.ts` plan check, `dashboard-security.test.ts` no-write check) now replace `:name` as well as `:id`, with a baseline written into a temp `baselines_dir` (`withBaseline`).
- **`baselines_dir` is resolved against the config file's folder** (`loadConfig`, Stage 4; `~` is home): before, it followed the cwd, so `serve` and the CLI found the files only when started from the same folder. The default `docs/notes/baselines` with the repo's `commons.yaml` is the repo's folder.
- **`model_spend_share` is neutral** in `DIRECTION` (decided in Stage 4): the value is the largest model's share, and spec §5 gives a direction only for cost, tokens, errors, oversize (lower) and `cache_read_share` (higher). A cost router (M11) that sends most spend to one cheap model raises the share while cost falls, so neither way is better: a move shows as `changed`, and the cost metrics score the router.

## 4. How to test

```bash
npx vitest run test/baseline.test.ts
npx vitest run test/cli.test.ts -t baseline
npx vitest run test/dashboard-api.test.ts test/dashboard-security.test.ts
```

`baseline.test.ts` prints `Tests  8 passed (8)`: every key and the engine runs on the seeded database, no prompt text and no conversation id in the JSON, a slash in a label refused, no overwrite, lower / higher / same verdicts, neutral `model_spend_share` as changed, n/a, and every name has a direction. The CLI tests spawn node on a temp `commons.yaml` (about 10 s each on Windows).

## 5. Known limits

- **A baseline is a computation over today's database**, not a frozen copy of rows: the same range taken later can differ if rows are written late into it.
- **The direction table is a judgement**: lower `tools_offered_mean` or `tool_calls_by_name` is "better", but fewer calls can also mean a less useful agent. Read the diff next to a benchmark run (Stage 5).
- **The 1% "same" band is relative to a**: a metric that moves from 0 to anything is never "same".
- **Group splits are kept but not diffed**: the diff compares the top-level `value` only.
- **`listBaselines` reads and parses every file** on each call; fine for tens of files, not for thousands.

## 6. What the next stage needs to know

- Stage 4 (Compare page) reads `GET baselines` and `GET baselines/:name` and needs `DIRECTION` in the browser. The plan's choice: a hand copy in `ui/lib/direction.js`, with a test that it equals `src/baseline.ts`.
- Stage 4 (Tools page) reads `GET tools`; `def_share` is an estimate (show "≈"), and `error_rate` is by text for OpenAI rows (record-and-turns.md, `textError`).
- Stage 5 fills `Baseline.benchmark` from `--benchmark <eval_run_id>`; the flag is not in the CLI yet.
- Process rule (§8, `docs/process.md`): a stage that changes behaviour cites a baseline diff in its `stages.md` line.
