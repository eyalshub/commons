# Module notes: config and catalog

Files: `src/config.ts`, `src/catalog.ts`, `commons.example.yaml`. Tests: `test/config.test.ts`, `test/catalog.test.ts`. Plan: Tasks 2–3 of `docs/superpowers/plans/2026-10-20-m1-passthrough-and-record.md`; spec §8.

## 1. What it does

`config.ts` reads `commons.yaml`, expands `$NAME` from the environment, validates the shape with zod, fills defaults (port 4000, `~/.commons`, `defaults.<kind>` = first provider of that kind) and expands `~`.
`catalog.ts` turns a requested model name into a provider and model: catalog entry, alias (`pick` tier or fixed `model`), or passthrough to `defaults.<format>`.
`defaultConfigText` produces the file `commons init` writes; `commons.example.yaml` is that output with every provider enabled.

## 2. What it exports and who uses it

From `src/config.ts`:
- `type Tier = fast | balanced | code | deep | long_context`; `type Price = { in?, out?, cache_read?, cache_write? }` (USD per million tokens); `type Provider = { kind: anthropic | openai, key?, url? }`; `type ModelEntry = { name, provider, tier, price? }`; `type Config = { port, data_dir, providers, models, aliases, defaults, memory, trajectory }`.
- `type MemoryConfig = { enabled: boolean; quiet_minutes: number; judge_model: string; reflection_model: string; embedding?: { provider: string; model: string }; max_memories_per_pass: number; inject_limit: number; inject_budget_bytes: number; withheld_tools: string[] }` (M2 Task 1; `withheld_tools` M7 Task 3; `inject_budget_bytes` M7 Task 7), as `Config.memory`. Defaults: `enabled` true when a fast-tier model or `judge_model` exists, else false (an M1 config with no fast model and no `memory:` block still loads; M2 closing review), `quiet_minutes` 15, `judge_model` the first catalog model with tier `fast` in file order, `reflection_model` the first fast model, else `memory.judge_model` when given, `embedding` absent (keyword search only), `max_memories_per_pass` 5, `inject_limit` 5, `inject_budget_bytes` 32768 (bytes of memory item lines a conversation's blocks may carry, context.md §2; the sample yaml and `commons.example.yaml` write it next to `inject_limit`), `withheld_tools` `["search_web", "fetch_url", "web_search", "webSearch", "WebSearch", "WebFetch"]` (tool names whose results reflection never reads, matched exactly and case-sensitively; `[]` turns the guard off; a non-string entry is a `ConfigError` at `memory.withheld_tools[<i>]`; the sample yaml writes the default line; `reflect.md`). `quiet_minutes`, `max_memories_per_pass`, `inject_limit` and `inject_budget_bytes` must be positive integers (review round 1; `0` is a `ConfigError` at `memory.inject_budget_bytes`). `loadConfig` rejects with `memory.judge_model: no catalog model with tier fast; set it or disable memory` when memory is explicitly set to `true`, no model is given and no fast model exists; with `memory.judge_model: no catalog model named X` (same for `reflection_model`) when a given name is not in the catalog; with `memory.embedding.provider: X is not a provider` or `X is not kind openai`. When memory is disabled and no fast model exists both model fields are `""`. `defaultConfigText` writes the spec §8 `memory:` block with `embedding` commented out, comments out the two model lines with the Anthropic provider, and writes `enabled: false` when neither the Anthropic nor the OpenRouter key is set (the example catalog has no other fast model). Used by the judge and reflection (M2 Tasks 5–6, M3) and by `commons memory` (Task 7).
- M6 stage 2: `Config` gains `clients: Record<string, ClientProfile>` (default `{}`; `type ClientProfile = { token, mode: chat | agent (default agent), project? (default personal in chat mode), side_models (default []), session_header? (lower-cased) }`, tokens `$NAME`-expanded like keys), `require_token` (false), `timezone` (IANA, default the system zone; an invalid one is `timezone: <zone> is not an IANA time zone`), `listen_extra` (default `[]`, read by nothing; since the M6 closing fixes a non-empty list is `listen_extra: not supported: a container reaches 127.0.0.1 via host.docker.internal; see README`) and `dashboard: { thresholds, daily_spend_cap_usd, storage_warn_gb }` (defaults `{}`, 1, 10). See profiles.md.
- M6.5 Stage 1: `Provider.discover?: boolean` (zod default `false`: fetch that provider's model list, discovery.md) and `Config.discovery: { refresh_hours: number }` (default 6; a value below 0.1 or not a number is `discovery.refresh_hours: <zod message>`). `defaultConfigText` is unchanged until Task 4.
- M7 Stage 3: `Config.routing: { fallback: boolean }` (zod default `{ fallback: true }`, D2; a non-boolean is `routing.fallback: <zod message>`): `true` lets a tier alias (`pick:`) try one other catalog model of the tier when its model fails before its first byte, `false` leaves the M6 path exactly, cooldowns included. `defaultConfigText` and `commons.example.yaml` end with a `routing:` block (fallback.md).
- M7.5: `Config.tools: ToolsConfig = { reach: { enabled, command, timeout_s, max_chars, concurrency } }` (zod defaults `false`, `"agent-reach"`, 60 (int ≥ 1), 20000 (int ≥ 100), 4 (int 1..32); a bad value is `tools.reach.<field>: <zod message>`), and `memory.withheld_tools` defaults to nine names: the six web ones plus `reach_read`, `reach_search`, `reach_subtitle`. `defaultConfigText` and `commons.example.yaml` end with a `tools:` block (tools.md).
- M10.6 §3.3: `Config.measure: MeasureConfig = { tool_result_warn_chars, search_tools, baselines_dir, review_model, review_max_chars }` (zod defaults 30000 (int ≥ 1000), `["search_web"]`, `"docs/notes/baselines"`, null, 12000 (int ≥ 1000)); a bad value is `measure.<field>: <zod message>`; `review_model` set must be a catalog model (`measure.review_model: no catalog model named <m>`). Required in the type (not optional like `backup`/`spend`), so readers need no fallback. `defaultConfigText` and `commons.example.yaml` gain a `measure:` block after `backup:` (`review_model` commented out).
- `loadConfig(path, env = process.env, opts?: { allowMissingKeys?: boolean }): Config`, throws `ConfigError`; with `allowMissingKeys` an unset `$NAME` expands to `""` instead of throwing (for read-only commands). Used by `commons serve`, `commons cost`, `commons check` (Tasks 9–10).
- `class ConfigError extends Error`.
- `defaultConfigText(env): string`. Used by `commons init` (Task 10) and by the example-file test.

From `src/catalog.ts`:
- `type Format = anthropic | openai`; `type Resolved = { requested, model, providerName, provider, entry?, source: catalog | alias | passthrough }`.
- `class Catalog`: `constructor(config)`, `resolve(name, format): Resolved` (throws `CatalogError`), `price(model): Price | undefined`, `has(model): boolean` (M4: a catalog entry with exactly that name; false for aliases and passthrough names; used by the router). Used by the request path (Task 9) and the cost report (Task 10).
- M4 (D2): a `pick` alias resolves to the first model of its tier **whose provider kind equals `format`**; none → `CatalogError` `aliases.<name>: no catalog model with tier <tier> for <format> clients until translation (M5)`. A `model` alias is not filtered.
- M5 (D2 = A, D1 = A): the filter is a preference. A `pick` alias resolves to the first model of its tier whose provider kind equals `format`; when none and `format` is `anthropic`, the first model of the tier (translated); none → `CatalogError` `aliases.<name>: no catalog model with tier <tier>`, with ` for openai clients` appended for an OpenAI client.
- M7 Stage 3: `aliasPick(name): Tier | undefined` (the tier of an alias with `pick`; undefined for a catalog name, a passthrough or an alias with `model:`) and `ofTier(tier, format, kind?): Resolved[]` (the yaml models of the tier in file order as `source: "alias"`; openai clients get openai-kind providers only, as `resolve`; with `kind`, that kind only; discovered models are never candidates). Used by `server.ts` step 3b (fallback.md).
- `class CatalogError extends Error`.
- M6.5 Stage 1: `type DiscoveredSource = Pick<Discovery, "models" | "find">`; `constructor(config, discovered?)` (every existing caller compiles unchanged). `price(model, provider?)`: the catalog entry's yaml `price` first (G4), else the discovered price on `provider`, or on each provider with `discover: true` in config order when omitted; also for a catalog entry without `price:`. `resolveIn(provider, name, format): Resolved`: unknown provider (own-property check) → `CatalogError` `no provider named <p>`; an alias → `resolve(name, format)` unchanged, even when its model is on another provider (C1); a catalog entry of that name **and** that provider → `source: "catalog"`; anything else → `passthrough` on that provider, even a catalog entry of another provider (Review Focus 3). `providerModels(provider): string[]`: that provider's catalog entries in file order, then its discovered ids not already listed, sorted by code unit, deduplicated; `[]` for an unknown provider. `resolve()` and `has()` never read discovered models (tested for every catalog name and alias).

## 3. Decisions that were not in the plan, and why

- `defaultConfigText` comments out a provider's **model lines and its `defaults` line** as well as the provider line when its key is absent. The plan said only the provider line, but then `commons init` with one key produced a file `loadConfig` rejects (`models[2].provider: openai is not a provider`). Ollama, which has no key, is always on. A test loads the keyless output.
- `commons.example.yaml` must equal `defaultConfigText` with all three keys set; a test enforces it (normalising CRLF, since `core.autocrlf` is on here).
- `$NAME` is expanded anywhere inside any string value, not only when the whole value is `$NAME`.
- Yaml sections with no content (`defaults:` followed by only comments) parse as `null`; they are treated as absent so zod defaults apply.
- Config also rejects a `defaults.<kind>` that names an unknown provider (`defaults.openai: x is not a provider`). The plan listed only the `models[i].provider` check.
- Passthrough `Resolved` objects carry an explicit `entry: undefined` key: the plan's `toMatchObject({ entry: undefined })` test fails on a missing key.
- `Catalog` stores the config as a plain field, not a constructor parameter property: Node's strip-only TypeScript rejects parameter properties (vitest accepted them, `node -e import` did not).
- After review round 1: an alias `model` that names no catalog model is rejected at load (`aliases.a: no catalog model named ghost`; the plan left this to the catalog, which still throws for a hand-built config), an alias with both `pick` and `model` is rejected (`aliases.a: pick or model, not both`), a yaml syntax error is `ConfigError: commons.yaml: <yaml message>`, an empty file reports `providers: Required`, and an empty-string env var counts as not set.

## 4. How to test

```bash
npm test
```

Passing output ends with `Test Files  14 passed (14)` and `Tests  173 passed (173)` at this stage (256 after the M2 closing review) (23 config, 7 catalog; the rest belong to later modules). Also run `npm run typecheck` (prints nothing) and `npm run check` (prints nothing). To check the no-build import path: `node -e "import('./src/config.ts').then(()=>import('./src/catalog.ts'))"` must exit 0.

## 5. Known limits

- Handled since review round 1 (each has a test): yaml syntax errors, an empty file, an empty-string env var, a `defaults` entry left null, an alias with both `pick` and `model`, an alias `model` outside the catalog.
- `defaults.<kind>` is not checked to be a provider of that kind; `defaults.anthropic: ollama` loads and would send Anthropic-format requests to an OpenAI endpoint.
- A `$NAME` that happens to appear in a literal string (a url with `$` in it) is expanded or rejected; there is no escape syntax.
- Zod's own messages are used verbatim after the dotted path (`models[0].tier: Invalid enum value. Expected 'fast' | ...`); only the custom checks have hand-written text.
- Unknown top-level keys are silently dropped, not rejected.
- `loadConfig` reads the file synchronously and once; no watching, no reload.
- Duplicate model names: `resolve` and `price` take the first in file order and nothing warns.
- `resolve()` looks up an alias with `aliases[name]`, so a name like `constructor` finds `Object.prototype`'s and throws `aliases.constructor: …` instead of passing through (pre-M6.5; `resolveIn` uses own-property checks).
- `price(model)` without a provider takes the first discovering provider that lists the name; a name on two discovering providers with different prices gets the first's.

## 6. What the next stage needs to know

- Error strings to match on: `providers.anthropic.key: $A is not set` (Review Focus 4; raise it before binding the port), `models[0].provider: nope is not a provider`, `aliases.a: needs pick or model`, `aliases.a: pick or model, not both`, `aliases.a: no catalog model named ghost`, `commons.yaml: <yaml message>`, `providers: Required`. Several zod issues are joined with `\n` in one `ConfigError`.
- `Resolved.provider` and `Resolved.entry` are the same objects held in `Config`, not copies. `Resolved.provider.key` is the provider's API key, so a `Resolved` must never be logged or stored whole; log `providerName` and `model`.
- `price()` returns `undefined` for uncatalogued models and for entries without `price`; the cost report must print "unknown", never zero, in that case.
- `data_dir` is absolute after `loadConfig` only when it starts with `~` (expanded with `path.join`, so backslashes on Windows); a relative value is left as written and the caller must resolve it against cwd. Build `<data_dir>/commons.db` and `<data_dir>/trajectories/` from it.
- M6 stage 2: a hand-built `Config` literal needs the five new fields (`clients: {}, require_token: false, timezone: "UTC", listen_extra: [], dashboard: { thresholds: {}, daily_spend_cap_usd: 1, storage_warn_gb: 10 }`).
- M6.5: a hand-built `Config` literal also needs `discovery: { refresh_hours: 6 }`; M7: and `routing: { fallback: true }`; M7.5: and `tools: { reach: { enabled: false, command: "agent-reach", timeout_s: 60, max_chars: 20000, concurrency: 4 } }`. M10.6: and `measure: { tool_result_warn_chars: 30000, search_tools: ["search_web"], baselines_dir: "docs/notes/baselines", review_model: null, review_max_chars: 12000 }` (the nine hand-built test configs were updated). `price()` is defined for a discovered name, so "unknown" now means neither yaml nor any list has it; a `:free` model is `{ in: 0, out: 0 }`; a discovered entry with an empty price (`{}`) is undefined, as unknown.
- Node runs `.ts` with type stripping only: no parameter properties, enums or namespaces anywhere in `src/`.

**M10.5 (2026-11-15):** see [stable-base.md](stable-base.md) for this module's part of the stable base (spend guard, skip_projects, backup).
