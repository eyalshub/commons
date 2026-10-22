# Module notes: compare

Files: `src/compare.ts`, the `compare` command in `src/cli.ts`. Tests: `test/compare.test.ts`, the `compare` tests in `test/cli.test.ts`. Plan: Tasks 5–6 of `docs/superpowers/plans/2026-10-21-m4-routing-and-compare.md`; spec §11, §14, §9 step 8.

## 1. What it does

`runCompare` sends one recorded request body (as stored: masked) or one prompt to several models in parallel, on purpose, never automatically.
Each call is an own-call row (`origin = 'commons'`, `purpose = 'compare'`) with one `compare_group` per run, in the replayed request's conversation or `cv_commons`; every refusal comes before the first call, so no partial group is written.
`renderCompareTable` prints one line per model: served provider, latency, tokens, cost from `priceRequests`, and the first 200 characters of the answer.

## 2. What it exports, and who uses it

From `src/compare.ts` (the seven names the plan pins):
- `type CompareSource = { requestId: string } | { prompt: string }`.
- `type CompareDeps = { catalog; store: RecordStore; log: (e: TypedError) => void; timeoutMs?: number /* 120_000 */; maxTokens?: number /* 1024, prompt only */ }`.
- `type CompareLine = { model, servedProvider: string | null, ms: number | null, input: number | null, output: number | null, cost: number | null, reported: boolean, answer: string, error: string | null }`.
- `type CompareResult = { group: string; conversationId: string; lines: CompareLine[] }`.
- `class CompareError extends Error`: every refusal. Messages: `request <id> not found`, `request <id> is not a completion` (endpoint other than `messages` / `chat_completions`), `request <id> has no stored body (trajectory.store_bodies is not full)`, `<m1>, <m2>: served by an anthropic provider; OpenAI bodies are not translated` (since M5, only an OpenAI-format row on Anthropic-kind models; every such model in one message), and a `CatalogError`'s message for a name the catalog cannot resolve.
- `runCompare(deps, { models, source }): Promise<CompareResult>`: models de-duplicated in order; `group = "cmp_" + 16 hex`. `requestId`: the row is read by id, the format comes from its endpoint, the body is `JSON.parse(request_json)`, each model goes through `llm.send` (which drops `stream` / `stream_options` and sets `model`). `prompt`: each model through `llm.complete` with `system: ""`, `user: prompt`, `maxTokens`. All calls `Promise.allSettled`, with `OwnCallDeps` on `conversationId`; lines in `models` order, a rejection giving `error` = its `code`, `answer: ""` and `null` provider, ms and tokens. `cost` / `reported` come from `priceRequests` over the group's rows, matched by `requested_model`.
- `renderCompareTable(r): string`: `compare <group>  conversation <id>`, then aligned columns `model  provider  ms  input  output  cost  answer`; `-` for NULL; `unknown` or `$` + 6 decimals, ` (reported)` when the provider reported it; the answer with whitespace runs collapsed to one space, trimmed, cut to 200 characters, or `error <code>`.

From `src/cli.ts`: `commons compare --models a,b[,c…] (--request <id> | --prompt-file <path>) [--max-tokens N] [--config path]`, and `keyMissing(config, providerName): string | null` (not exported; cli.ts exports nothing), see cost-and-cli.md §2.

## 3. Decisions not in the plan, and why

- **Every model is resolved before any call in prompt mode too**, and a `CatalogError` (an alias with no matching model, a passthrough name with no `defaults.<format>`) becomes a `CompareError`. Inside `complete` it would have rejected without a `code`, after other models' rows were written.
- **The CLI's key check resolves models with the recorded row's format** (read with one `select endpoint` before `runCompare`), or `anthropic` for a prompt, the format `complete` resolves with. A name that does not resolve is skipped there and refused by `runCompare`. A key-missing model is therefore reported before a format mismatch when both apply.
- **An unreadable prompt file** exits 1 with `prompt file <path> cannot be read`; the plan pinned only the empty message.
- **`--max-tokens` with `--request`** is accepted and ignored: the replayed body carries its own `max_tokens`.
- **An error line has `null` provider, ms and tokens** (from the rejection, as the plan says), although the row stores the duration and the configured provider.

## 4. How to test

```bash
npx vitest run test/compare.test.ts test/cli.test.ts
npm test
```

`test/compare.test.ts` runs 9 tests against a local `node:http` mock answering both formats (500 for a model whose name starts with `fail`, a reported cost and provider under `/openrouter.ai/`), with a client request recorded through `RecordStore.write` and `TurnTracker.apply` whose body holds `TOKEN=supersecretvalue123456` and `stream: true`. The cli file adds 6 spawned-CLI tests. After this stage `npm test` ends with `Test Files  22 passed (22)` and `Tests  367 passed (367)`. `npm run typecheck` and `npm run check` print nothing; `node -e "import('./src/compare.ts')"` prints nothing and exits 0.

## 5. Known limits

- **The replayed body is the masked one, with no memory block.** A secret the model needed (a token in the prompt) arrives masked, so the answer may differ from the original; the memory block Commons injected is not in the stored client body, so the compared models answer without it.
- **Only `store_bodies: full` rows can be replayed**: with `delta` or `none`, `request_json` is NULL and compare refuses.
- **One direction is translated (D1 = A)**: an Anthropic-format request can be compared on any model (`openai`-kind ones get it translated through `send`); an OpenAI-format request only on `openai`-kind ones. A translated line answers the translated body, so thinking and `cache_control` are dropped for that model.
- **Calls run in parallel**, so each line's latency includes contention with the others (same provider, same machine); it is not a clean benchmark.
- **`--prompt-file` sends no system prompt** and one user message; models that behave differently without one are compared as they are.
- **No retry and one timeout (120 s) per call**; a slow model shows as `error upstream.timeout`.
- **Tool calls are not shown**: the answer column is the text only (llm.md §5), so a replay of an agent request whose answer is a tool call prints an empty answer.
- **A prompt-mode refusal can leave an empty `commons.db` and `trajectories/`** in a fresh `data_dir` (both are created before the key and model checks); harmless, the next run uses them.
- **Rows go to the replayed request's conversation**, bumping its `request_count` and `last_at` and appending to its trajectory file; `cost --last` and the reflection picker read `origin = 'client'` only, so they are not moved (`cost --last` is tested).

## 6. What the next stage needs to know

- Compare uses `catalog.resolve`, never `route`: comparing `commons-auto` resolves its pick for the format but never reads or writes a binding.
- The live smoke: `commons compare --request <id> --models <two OpenRouter models>` against a recorded OpenAI-format request; the OpenRouter rows should print `(reported)` and the provider OpenRouter chose.
- M5 stage 3 narrowed the format refusal in `runCompare` and `send` to an OpenAI body on an Anthropic-kind model; the reverse is translated.
