# Module notes: cost and cli

Files: `src/cost.ts`, `src/cli.ts`. Tests: `test/cost.test.ts`, `test/cli.test.ts`. Plan: Task 10 of `docs/archive/plans/2026-10-20-m1-passthrough-and-record.md`, Task 4 of `docs/archive/plans/2026-10-21-m4-routing-and-compare.md`; spec §14, §9 step 8, §8 (prices), §18.

## Commands

| Command | What it does | Module doc |
|---|---|---|
| `init` | writes `commons.yaml` | this page |
| `serve` | runs the gateway, worker, discovery, backup and dashboard | this page, `server.md` |
| `dashboard` | prints a fresh one-time dashboard link | `dashboard-api.md` |
| `cost` | prices one conversation | this page |
| `check` | runs the private-material script | this page |
| `memory` | list, show, search, add, delete, restore, move | `memory-cli.md` |
| `reflect` | reflects quiet conversations now | `reflect.md`, `worker.md` |
| `compare` | one prompt or request through several models | `compare.md` |
| `eval` | runs annotation evals | `eval.md` |
| `eval-retrieval` | retrieval quality on a fixed set | `eval.md` |
| `baseline` (and `baseline diff`) | writes or compares metric snapshots | `baseline.md` |
| `judge` | re-grades a sample of ladder chats | `judge.md` |

## 1. What it does

`cost.ts` prices recorded request rows: catalog price or an override per row, a provider-reported cost winning over the computed one, `unknown` for anything it cannot price, and two totals (`agent` for the client's rows, `overhead` for `origin = 'commons'` rows).
`cli.ts` is the `commons` binary: `init` writes `commons.yaml`, `serve` wires config, catalog, store, turns and server together and listens, `cost` prints a conversation's table, `check` runs the private-material script.
Both run under Node's strip-only TypeScript mode: no build, no bundler, `node:util.parseArgs` for the flags.

## 2. What it exports and who uses it

From `src/cost.ts` (the four names the plan listed; later stages exported more, see the M6 stage 1b notes below: `CostResult`, `PricedRow`):
- `type PriceOverride = Partial<Record<"in" | "out" | "cache_read" | "cache_write", number>>`.
- `type CostLine = { seq, model, usage: Usage, reported: number | null, computed: number | null, unknown: boolean }`.
- `priceRequests(rows: RequestRow[], catalog: Catalog, override?: PriceOverride): { lines, agent, overhead, unknownModels }`. `computed = (input×in + output×out + cache_read×cache_read + cache_write×cache_write) / 1e6`, `null` when any usage field is `NULL` or when a price field is missing for usage the row has (a missing field only passes when that usage is exactly `0`; a missing price is never a zero price); the row's cost is `reported ?? computed`; `unknown` is true when both are `null`, and such rows are left out of both totals. Rows with `endpoint = 'count_tokens'` are skipped before anything else (branch review): a token count has no usage and is never spend, so it is in neither the table, the totals nor `unknownModels`. `unknownModels` lists, once each in first-seen order, the served models whose (catalog or merged override) price has such a gap on a row without a reported cost; `NULL` usage counts as needing every field, so an uncatalogued model is listed even when its rows carry no usage. **Fields a format never carries (M4, D1 option A):** when `usage_input` is not `NULL` (the usage frame arrived), pricing reads a `NULL` `cache_read` or `cache_write` as 0 on a `chat_completions` row, and a `NULL` `output`, `cache_read` or `cache_write` as 0 on an `embeddings` row; `computed` uses that priced copy, so a `messages` row, and any row with `NULL` `usage_input` (aborted stream, error), stays `unknown`. The `unknownModels` gap check zeroes those fields whatever `usage_input` is (review round 1): a failed embedding or chat row of a model priced for everything its format carries is `unknown` but does not list the model. `CostLine.usage` is the stored usage, so the table still prints `-` for those fields.
- M5 (Task 8): a row's usage is **OpenAI-format** when its `endpoint` is `chat_completions` or `embeddings`, or it is `messages` and `served_model` resolves (`catalog.resolve(served_model, "anthropic")`: a catalog entry, or a passthrough name on `defaults.anthropic`) to an `openai`-kind provider (a translated row; review round 1 added the passthrough case). On OpenAI-format usage the D1 NULL rule applies as for `chat_completions`, and the priced input is `max(0, usage_input − (cache_read ?? 0))` (F1: OpenAI's `prompt_tokens` includes the cached tokens, which are priced once, at `cache_read`). `CostLine.usage` and the table keep the stored values.
- `renderCostTable(result): string`: a column-aligned table (`seq model input output cache_read cache_write cost`, `-` for a `NULL` usage field, `unknown` or `$0.001234`, with ` (reported)` after a provider-reported cost), a blank line, `agent $…` and `overhead $…` to six decimals, then `cache hit N.N% of agent prompt tokens (read of total)` when agent rows carry usage (`cacheRead` / `prompt` on the result: client rows with non-`NULL` `usage_input`, prompt = priced input + cache_read + cache_write, so an OpenAI-format row's cached tokens count once; a silent drop here is how a cache-breaking change shows up), and, when `unknownModels` is non-empty, one line naming them and the two ways to price them.

`src/cli.ts` exports nothing; it runs on import. Commands and exit codes: `init` (1 when `commons.yaml` exists), `serve [--config path]` (1 with the `ConfigError` message on stderr before anything is opened or bound, or with `port <n> is in use`; once listening it prints one line per completed request, `<status> <served model> <input|cache_read|output> tokens <duration> ms`, `-` for a `NULL` usage field, never a body or a header), `cost [<conversation> | --last] [--config path] [--input N] [--output N] [--cache-read N] [--cache-write N]` (1 when the database or the conversation does not exist; loads the config with `allowMissingKeys`, so it runs in a shell without the provider keys), `check` (the script's own exit code), `compare --models a,b[,c…] (--request <id> | --prompt-file <path>) [--max-tokens N] [--config path]` (M4, see compare.md: loads the config with `allowMissingKeys`; exit 2 for no or empty `--models`, neither or both sources, a positional, or `--max-tokens` not a positive integer; exit 1 for `--request` with no database (`no conversations recorded in <path>`), a prompt file unreadable or empty (`prompt file <path> is empty`), any model whose provider key is missing (`compare <model>: $VAR is not set`, checked for every model before any call) or a `CompareError` (its message); exit 0 once the calls ran, failed models included; the table on stdout, typed errors as JSON on stderr), anything else, an unknown flag, `--help` or a flag without its value prints the usage line and exits 2 (no stack trace); a non-numeric override value exits 1 naming the flag as typed. Used by `package.json` `bin` and the `serve` script.
- M5 (Task 9, D3): `serve` builds the request-path `embedOf` with `timeoutMs: REQUEST_EMBED_MS` (200, exported by `context.ts`, see context.md) inside the 300 ms context budget; CLI and worker embeddings keep 5000 ms.
- `keyMissing(config, providerName): string | null` (internal to `cli.ts`, M4): `null` when the provider has a key or is a local server (kind `openai`, a `url`, no key written in the YAML), else the name to set: the `$VAR` as written, or `providers.<p>.key`. `reflectionKeyMissing` prefixes it with `memory.reflection_model <name>: ` (message unchanged); `compare` with `compare <model>: `.

M6 stage 1b (Task 7):

- `type PricedRow = RequestRow & { provider_kind?: string | null; price_json?: string | null }`; `type CostResult` (now exported) gains `side`.
- `priceRequests(rows: PricedRow[], catalog, override?)`: price = override over the row's run snapshot entry for its served model when `price_json` is present, else `catalog.price`; usage format from `provider_kind` (`openai` on a `messages` row = translated, OpenAI usage; `anthropic` = Anthropic usage; anything else = M5's catalog lookup); F1 and the NULL rule unchanged. `agent` is client rows with no purpose (spec §8); client rows with a purpose (side calls) sum into `side` (and a `side` line on the table) and stay out of the cache-hit share.
- M6.5 Stage 1: nothing in `cost.ts` changed. A run's `price_json` can now gain keys after it starts: `addRunPrice(db, runId, model, price)` (runs.ts, evidence.md) adds a used discovered price when the key is absent and never changes one, so a row still prices from its run's snapshot and a later refresh never changes an earlier run's cost (C3). `catalog.price(model)` (the fallback for rows without a snapshot) also returns a discovered price when a `Discovery` is attached (config-and-catalog.md).
- M10.6 Stage 3: `baseline --range 7d|30d|<from>..<to> --label <name> [--tz <zone>] [--config path]` (prints the written file's path; exit 2 usage, 1 no database, bad label or existing file) and `baseline diff <a> <b>` (a table, exit 0; 1 on an unreadable file). Both load the config with `allowMissingKeys`; see baseline.md.
- `RecordStore.pricedRows(conversationId)`: requests left join `request_meta` and `engine_runs`, ordered by seq. `commons cost` prices from it.

## 3. Decisions not in the plan, and why

- **Prices are looked up by `served_model`**, not `requested_model`: it is the model that was billed, and it is what an alias or a later `commons-auto` re-pick resolves to.
- **An override merges over the catalog price per field** (`{ ...catalogPrice, ...override }`), so `--output 100` alone changes only the output rate; a full override prices every row, catalogued or not, and empties `unknownModels`, while a partial override on an uncatalogued model leaves the row `unknown` (review round 1: it used to price the missing fields at zero). The plan said "applies to every request regardless of model" and left partial overrides open.
- **A reported cost makes a row known even when its model is uncatalogued**, and keeps the model out of `unknownModels`: the number on the table is real, nothing is missing.
- **`cost` builds a `RecordStore`** to reuse `conversation(id)` and `requests(id)` (the plan's interface) instead of repeating their SQL; only `serve` creates `data_dir/trajectories`, so `cost` on a fresh `data_dir` fails without leaving anything behind.
- **`--last` is the conversation of the latest `origin = 'client'` request** (`max(requests.at)`; was the greatest `last_at` until the M3 closing fixes, but reflection's own calls are recorded on the client conversation and move its `last_at`); a positional id wins over `--last`; `cost` with neither also takes the last one.
- **`serve` binds `127.0.0.1`**, not every interface: the printed URL says `localhost` and the provider keys sit behind that port. `listen(port)` alone would have exposed them on the LAN.
- **Relative `data_dir` resolves against the current directory** (`path.resolve`), as config-and-catalog.md §6 asked the caller to do; `~` was already expanded by `loadConfig`.
- **`check` runs the script on the current directory**, which is this repository in every intended use; the script's path is taken relative to `cli.ts`, so `npx commons check` from elsewhere still finds it.
- **M6.5: `cost` builds its `Catalog` without a discovered source**, so a row with no run snapshot (`price_json` null) is priced from the yaml only, never at today's live discovered price; a discovered price reaches `cost` only through the run snapshot the server added it to.
- **`init` writes with the `wx` flag** and turns `EEXIST` into the refusal, instead of a check-then-write; it also prints which providers were commented out and the next command.

- **The D1 rule keys on `endpoint`** (M4; M5 adds translated `messages` rows, found through the catalog), not the provider kind: the endpoint is what decides which usage fields the answer's format has, and it is on every row. An OpenAI `chat_completions` answer that does report `prompt_tokens_details.cached_tokens` stores it and is priced from it as before.

## 4. How to test

```bash
npm test
```

All tests pass (`npm test` prints the counts, not this page). The cost tests build `RequestRow`s by hand for each pricing rule and, for the fixture total, replay `fixtures/claude-code-loop.jsonl` through the real server against the mock upstream, pin the nine rows' usage, and compare `agent` with the hand sum written in the test (`0.0237506` USD at the spec §8 prices, six decimals). The cli tests spawn `node src/cli.ts` in a temp directory with an environment holding no provider keys; the `serve` test waits for the `listening` line, fetches `/health` and kills the child. Also run `npm run typecheck` and `npm run check` (both print nothing) and the no-build import check, which prints the usage line and exits 2:

```bash
node src/cli.ts
```

The live smoke is in README "Verified with": `node src/cli.ts serve --config <file>` with a real `ANTHROPIC_API_KEY`, one `claude -p "say hi"` with `ANTHROPIC_BASE_URL` set, then `node src/cli.ts cost --last --config <file>`.

## 5. Known limits

- **`cost` with a missing key masks nothing for that provider**: an unset `$NAME` expands to `""`, which `ownSecrets` drops, but `cost` never stores anything, so nothing is at stake. `serve` still fails early on the same config.
- **`--last` never lands on `cv_commons`** or a conversation with only own calls; with no client request recorded at all it says `no conversations recorded`. `cost cv_commons` still prints the own-call rows.
- **No way to list conversations.** `cost` takes an id or `--last`; finding an older conversation's id means opening the database or the `trajectories/` directory.
- **No grouping by turn, date range or model**, and no per-conversation summary beyond the two totals; `turn_id` is not printed.
- **`check` does not print configuration problems**, although spec §14 says it should; it runs the marker script only.
- **Totals are plain floating-point sums** printed with `toFixed(6)`; the test compares to six decimals for that reason.
- **Concurrent access.** `cost` opens the database read-write (`openDb` runs `create table if not exists`) ; since M2 stage 5 `openDb` sets `busy_timeout = 5000`, so a collision with a `serve` write waits up to 5 s before `SQLITE_BUSY`, which `cost` prints as one line (`database is locked`) and exits 1 (record-and-turns.md §5).
- **`serve` has no graceful shutdown**: Ctrl-C ends the process at once, and an in-flight request's row is never written (server.md §5). A listen failure other than a port in use prints Node's error message and exits 1.
- **`init` writes only to the current directory** and reads only `process.env`; there is no `--force` and no `--path`.
- **The smoke produced no priced row** (no API key on the author's machine; see README). The cost path on real provider usage is covered by the fixture replay only.
- **Session fallback for current Claude Code: fixed.** Claude Code 2.1.302 sends `metadata.user_id` as a JSON string with a `session_id` field; `identify` now parses that form as well as the older `session_<uuid>` one (see `redact-and-identity.md` section 3), so a client without the header keeps its session identity.

- **A `chat_completions` row from a provider that bills cache writes** but never reports them (none known) would be under-priced by the cache-write share instead of printing `unknown`; a reported `cost_usd` (OpenRouter, since M4 own calls too) still wins.
- **A remote embedder on the request path usually misses its 200 ms** (D3): search falls back to keywords and each miss is an error row (`origin commons`, `purpose embedding`) in the client's conversation since M6 (context.md §5).
- **The M1 fixture total (`0.0237506`) covers Anthropic rows only**; the D1 rule and F1 are covered by hand-built `RequestRow`s.
- **A translated row is recognised by its recorded provider kind** (M6); only rows of kind `unknown` (pre-M6 rows whose served model was not in the catalog at the first M6 start) are still read through today's config: a model that has since left the catalog resolves through today's `defaults.anthropic`, and with no `defaults.anthropic` it is priced as Anthropic usage.
- **Prices are frozen per engine run** (M6): a price added or changed in `commons.yaml` reaches only rows of later runs; earlier rows of a model the run had no price for stay `unknown` unless `--input/--output/…` is passed. The legacy run's snapshot is the catalog of the first M6 start, not what pre-M6 rows were really charged.

## 6. What the next stage needs to know

- M6.5: a row of a model whose price is in neither the start snapshot nor added by `addRunPrice` stays `unknown`, even when the discovered list has a price today; Stage 2 must call `addRunPrice` for every request whose `catalog.price(model, provider)` is defined, including catalog entries without a `price:` line (discovery.md §6).

- `origin = 'commons'` rows now exist (M2: the judge and embedding calls, recorded under `cv_commons` by `serve`'s worker and by `memory add`/`search`, so `cost cv_commons` is where they sum into `overhead`; since M6 the request-path query embedding is a row of the client's conversation instead, context.md §5; see llm.md); reflection and compare rows will too; set `origin` and `purpose` on the `RequestRecord` and the report needs no change. Rows priced from a provider's `cost_usd` (OpenRouter's `usage.cost`) print ` (reported)`.
- `priceRequests` is pure and takes any `PricedRow[]` (a plain `RequestRow` prices at today's catalog); a future `cost --project` or `--since` only needs a different query, joined like `pricedRows`.
- `compare` rows (M4) are `origin = 'commons'`, `purpose = 'compare'` in the replayed request's conversation (or `cv_commons`), so `cost <conversation>` puts them in `overhead` and `--last` ignores them; a new command that needs a provider key checks it with `keyMissing` before any call.
- `cli.ts` runs its command at import time, so nothing in `src/` may import it; tests spawn it.
- Observed from Claude Code 2.1.302 through the gateway: path `/v1/messages?beta=true`; headers `authorization` (dropped at the edge), `x-claude-code-session-id`, `anthropic-version`, `x-app`, `user-agent: claude-cli/2.1.302 (external, claude-desktop, agent-sdk/0.3.299)`, and `x-commons-project` when `ANTHROPIC_CUSTOM_HEADERS` is set; `metadata.user_id` is `{"device_id", "account_uuid", "session_id"}` as a JSON string; a `GET /api/hello` probe (404 from Commons, harmless); and nine retries within two minutes when the upstream answers 401, so a wrong key looks like a hang to the user. `identify` now parses the JSON `user_id`; consider having `serve` print a one-line hint on repeated `upstream.http_401`.

**M10.5 (2026-11-15):** see [stable-base.md](stable-base.md) for this module's part of the stable base (spend guard, skip_projects, backup).

## Routing ladder, Task 7: commons judge (2026-11-18)

`cli.ts` gains `judge` in the `commands` map, one `USAGE` line (`commons judge --model <name> [--sample 20%] [--since 7d] [--max-usd 0.50] [--config path]`) and four flags: `--sample`, `--since`, `--model`, `--max-usd`. `--model` is required (exit 2 with the usage otherwise). `--sample` takes `20%` or `20` (0 < n ≤ 100), `--since` takes `<n>d`, `--max-usd` takes a number ≥ 0. A model whose provider key is missing fails before the database opens. The own calls come from `ownCalls(config, records, sink).own`, recorded on `cv_commons`. Everything else is in `judge.md`.
