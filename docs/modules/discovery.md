# Module notes: discovery

Files: `src/discovery.ts`; touches `src/config.ts` (`Provider.discover`, `Config.discovery`), `src/events.ts` (`EventKind` `"discovery"`), `src/catalog.ts` (`DiscoveredSource`), `src/runs.ts` (`addRunPrice`). Tests: `test/discovery.test.ts`, fixture `test/fixtures/openrouter-models.json`; config, catalog and runs tests appended. Plan: Tasks 1–2 of `docs/archive/plans/2026-10-25-m6.5-model-discovery.md`; spec §3, §4, §7, C2–C3.

## 1. What it does

Fetches the public model list of each provider with `discover: true` (`GET <url>/models`, no key), parses it as OpenRouter's shape, keeps it in memory per provider and in `<data_dir>/models/<provider>.json`.
Loads that cache synchronously at start, refreshes every `discovery.refresh_hours` (default 6) on an unref'd timer, and never throws or blocks: every failure is one `discovery` event and the previous list stays.
`Catalog` reads the lists for prices, provider-scoped resolving and per-provider listings; routing and `resolve()` never see them.

## 2. What it exports, and who uses it

From `src/discovery.ts` (Stage 2 wires it into `serve` and the dashboard reader):
- `type DiscoveredModel = { id: string; price: Price; context: number | null; tools: boolean }` (price in USD per million, a field absent when the list gives none).
- `FETCH_TIMEOUT_MS = 10_000`.
- `parseOpenRouter(json: unknown): DiscoveredModel[]`: drops entries whose `architecture.output_modalities` lacks `"text"` and entries without a string `id`; `pricing.prompt/completion/input_cache_read/input_cache_write` (USD per token strings) ×1e6 → `in/out/cache_read/cache_write`; a missing, negative or non-numeric string → that field absent; `:free` ids → `in 0, out 0`; `tools` = `supported_parameters` includes `"tools"`; `context` = `context_length` or null. Throws when the body has no `data` array.
- Image input (2026-11-18): `vision: true` when `architecture.input_modalities` includes `"image"`, the key absent otherwise; the cache schema reads `vision` as optional, so a cache written before it loads with no vision until the next refresh (`start()` fetches at once).
- `cachePath(dataDir, provider): string` → `<dataDir>/models/<provider>.json`; throws on a name outside `/^[a-z0-9_-]+$/i`.
- `readCache(dataDir, provider): { fetchedAt, models } | null`: null when missing, not JSON or not the cache shape (zod-checked).
- `class Discovery`: `constructor(config, { fetch?, event?, now? })`; `load()` (sync, cache → memory, never fetches); `start()` (refresh each discovering provider now, not awaited, then every `refresh_hours`; calls `stop()` first); `stop()` (also aborts every fetch in flight; a result that arrives after it emits no event and writes no cache, Stage 2 review); `refresh(provider): Promise<void>` (never rejects; a provider absent or without `discover: true` is a no-op); `models(provider)` (`[]` when none); `find(provider, id)`.

Events (kind `discovery`, `json` only): `discovery.ok { provider, count }`, `discovery.failed { provider, reason }` (`HTTP 500`, `invalid JSON: …`, `no answer within 10000 ms`, `provider has no url`, `cache write: …`), `discovery.cache_ignored { provider, reason }` (a cache file exists but does not read).

From `src/config.ts`: `Provider.discover?: boolean` (zod default `false`); `Config.discovery: { refresh_hours: number }` (default 6; below 0.1 or not a number → `ConfigError` `discovery.refresh_hours: …`).

From `src/catalog.ts`: `type DiscoveredSource = Pick<Discovery, "models" | "find">`; `new Catalog(config, discovered?)`; `price(model, provider?)`, `resolveIn(provider, name, format)`, `providerModels(provider)` (config-and-catalog.md).

From `src/runs.ts`: `addRunPrice(db, runId, model, price)` (evidence.md).

## 3. Decisions not in the plan, and why

- **Timeout by `setTimeout` + `AbortController` + `Promise.race`, not `AbortSignal.timeout`.** Vitest's fake timers do not drive `AbortSignal.timeout` (Review Focus 1 asks for a fake-timer test), and the race also bounds a fetch that ignores its signal and the body read.
- **A cache write that fails after a good fetch** keeps the new list in memory and emits `discovery.failed` with reason `cache write: …` instead of `discovery.ok`; one event per fetch either way. The tmp file is `<path>.tmp` (one fixed name; the next write replaces it).
- **`load()` emits `cache_ignored` only when a file exists**; no file at all (first start, offline) says nothing.
- **The refresh interval is capped at 2³¹−1 ms** (~596 h): `setInterval` turns a larger delay into 1 ms.
- **A negative or non-numeric price string is absent**, not 0 (OpenRouter uses `"-1"` for routers whose price varies); a `"0"` string is a real 0.
- **The fixture** is six live entries of 2026-10-25 cut to `id, name, context_length, architecture, pricing, supported_parameters`. No live entry lacked `pricing.completion` or a text output, so two were hand-edited: `minimax/minimax-m3.1-flash` lost `completion`, `google/gemini-nano-banana-2.1` outputs `["image"]` only.
- The plan names `docs/modules/events.md`; there is none. `EventKind` and `runs.ts` are documented in `evidence.md`, so the `discovery` kind and `addRunPrice` went there.
- Review fix: a discovered entry whose price parsed to `{}` (every price string missing or invalid) is not a price: `Catalog.price` returns undefined for it, so `{}` never reaches a run snapshot, where a key can never be replaced. `refresh_hours` has a floor of 0.1 (6 min) so a tiny value cannot spin the timer.
- `price(model)` falls back to the discovered price for a catalog entry **without** a `price:` line too (the featured 20 of G6 have none); a yaml `price:` still wins whole, not per field.

## 4. How to test

```bash
npx vitest run test/discovery.test.ts test/config.test.ts test/catalog.test.ts test/runs.test.ts
npm test
```

Passing: `Tests  636 passed (636)` at Stage 1 (618 before; 9 discovery, 1 config, 7 catalog, 1 runs added). `npm run typecheck` and `npm run check` print nothing. No test touches the network: `fetch` is injected; the rename crash is simulated with `vi.mock("node:fs")`.

## 5. Known limits

- Only OpenRouter's list shape is parsed; a `discover: true` on another provider runs `parseOpenRouter` on whatever it returns (an OpenAI `/models` has no prices, so its models get `price: {}`).
- `find` is a linear scan (467 entries); fine per request, not a hot path for thousands.
- Refreshes are not serialised: a timer refresh overlapping a slow one may finish first; the later finisher's list wins.
- **Prices are keyed by name, not by provider.** A yaml `price:` is looked up by model name across all providers, so a scoped request for another provider's catalog name (`/p/openrouter` with `gpt-5-codex`) is priced at that entry's yaml price, not OpenRouter's. Within one run the first price used for a name is kept for every row of that name (the `price_json` key is the name only; `addRunPrice` never replaces a key), so the same name on two providers with different prices shares one price per run.
- Two processes writing the same cache file race on `<path>.tmp`; only `serve` refreshes (the reader only loads), so this does not arise today.
- No event is cleared or deduplicated: an offline machine adds one `discovery.failed` per provider per refresh (4 a day at 6 h), under the events cap.

## 6. What the next stage needs to know

- **Wired (Stage 2, Task 3):** `serve` builds one `Discovery(config, { event: sink.event })`, calls `load()` before `new Catalog(config, discovery)`, `start()` inside the `listen` callback and `stop()` on the server's `close`; `/health` answers while the first fetch hangs (cli test with a TCP server that accepts and never answers). The dashboard reader's worker builds its own `Discovery(config)` and only calls `load()` (no events: serve's own `load()` already reported a bad file), so it sees the cache as of the worker's start, not later refreshes.
- The price gap noted here at Stage 1 is closed: the server calls `addRunPrice` whenever `catalog.price(model, provider)` is defined, so featured entries without a `price:` line are priced (server.md §3). `commons cost` builds its `Catalog` without a discovered source, so a row without a run snapshot never takes today's live price.
- For Stage 3 (chat UIs): a provider endpoint is `http://<host>:<port>/p/<provider>/v1` (base URL for an OpenAI client); its `/models` lists the featured entries then the discovered ids; `commons-task` and `commons-auto` resolve there too (C1). An unknown provider name is a 404 `no provider named <p>`.
- Every hand-built `Config` literal needs `discovery: { refresh_hours: 6 }`.
