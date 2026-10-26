# Module notes: fallback

Files: `src/fallback.ts`; changes in `src/forward.ts` (the second attempt), `src/server.ts` (step 3b, the events), `src/catalog.ts` (`aliasPick`, `ofTier`), `src/config.ts` (`routing.fallback`), `src/events.ts` (`"fallback"`), `src/cli.ts` (one `Cooldowns` per `serve`), `src/dashboard/queries.ts` (`models().fallbacks`), `ui/pages/models.js` (`fallbackTable`), `test/helpers/mock-upstream.ts` (`statusByModel`, `routing`, `cooldowns`). Tests: `test/fallback.test.ts` (6), `test/forward.test.ts` (6 appended), `test/server.test.ts` (10 appended), `test/dashboard-api.test.ts` (1), `test/ui-lib.test.ts` (1), `test/xss.test.ts` (the models view). Plan: Tasks 4–5 of `docs/superpowers/plans/2026-10-25-m7-reliability-and-memory-safety.md`; spec §8, §11, §13 D2.

## 1. What it does

A request whose model is a tier alias (`pick:`, `commons-auto` included) and whose first upstream attempt fails before its first byte (429, 5xx, or no connection) is tried once more on the next model of the tier, before the client is headed; the failed model is cooled for `Retry-After` (capped at 60 s, default 5 s) whenever a fallback was attempted (there was something to fall to), and a fallback model that fails the same way is cooled too.
A cool bound model is skipped for the request when the tier has a warm candidate; the binding is left as it is and comes back when the cooldown ends.
Every attempt that did not answer is one `fallback.<reason>` event on the request's row, and Models & routing counts them per model.

## 2. What it exports, and who uses it

From `src/fallback.ts`:
- `type FallbackReason = "rate_limited" | "unavailable" | "unreachable" | "cooldown"`; `type Attempt = { model, provider, reason, status: number | null, retryAfter: string | null, ms }`.
- `COOLDOWN_DEFAULT_S = 5`, `COOLDOWN_MAX_S = 60`.
- `class Cooldowns`: `coolDown(model, retryAfter, now = Date.now()): number` (returns `until` in ms; `Retry-After` as an integer of seconds or an HTTP date relative to `now`; a past date, garbage or no header → 5 s; capped at 60 s); `isCool(model, now?)`: true until `until`; an expired entry is forgotten on the read. In-memory, per process: `serve` builds one and passes it as `ServerDeps.cooldowns`; `createServer` builds its own when none is passed (tests pass a pre-cooled one).
- `reasonOf(status, unreachable): FallbackReason | null`: `unreachable` → `unreachable`; 429 → `rate_limited`; ≥ 500 → `unavailable`; anything else (4xx, 2xx, null) → null.
- `pickFallback(all, failed, cool, now?)`: the first of `all` whose model is not `failed` and not cool, in catalog order; undefined when none.

From `src/catalog.ts` (M7): `aliasPick(name): Tier | undefined` (the tier of an alias with `pick`; undefined for a catalog name, a passthrough, an alias with `model:`); `ofTier(tier, format, kind?): Resolved[]` (the yaml models of the tier in file order as `Resolved` with `source: "alias"`; an openai-format client gets openai-kind providers only, as `resolve` does; with `kind`, that kind only).

From `src/config.ts`: `Config.routing: { fallback: boolean }` (zod default `{ fallback: true }`; a non-boolean is `routing.fallback: <zod message>`); the sample yaml and `commons.example.yaml` carry a `routing:` block.

From `src/forward.ts`: `UpstreamRequest.fallback?: Resolved`, `UpstreamRequest.onAttempt?: (a: Attempt) => void`; `Captured.servedModel` (the model of the attempt that answered) and `Captured.attempts: Attempt[]` (the failed first attempt when the fallback ran, else `[]`). `forward` runs `attempt(req)`; when `req.fallback` is set and the first attempt is a fallback-class failure (`reasonOf ≠ null`, client not aborted, the fetch threw or the status is known and nothing was headed), the failed body is cancelled (`res.body?.cancel()`, not awaited, so a body that never ends cannot hold the fallback), `req.onAttempt?.(attempt)` is called at once (the server cools the model there), the `Attempt` is kept, and `attempt({ ...req, resolved: req.fallback })` runs once with no fallback of its own: the body is prepared again (translation and `model` per candidate), and `translated`, `servedProvider`, `droppedFields`, `firstByteMs` (from the request's start) describe the attempt that answered. The client is headed only after that decision; the passthrough bytes of the answering attempt are untouched.

From `src/server.ts` (step 3b, after the two format refusals): `tier = config.routing.fallback && endpoint !== "count_tokens" ? catalog.aliasPick(body.model) : undefined` (a tier alias falls back on every URL, `/p/<provider>/v1` included; a named or passthrough model never does: `aliasPick` is undefined for it); `all = catalog.ofTier(tier, format, chat ? undefined : resolved.provider.kind)` (agent mode = no chat profile matched: the same provider kind only), and on `/p/<provider>/v1` (`scope` set) filtered to `r.providerName === scope`: the fallback stays on the URL's provider; then `alt = pickFallback(all, resolved.model, cool)`: when `alt` exists and the resolved model is cool, `alt` serves this request (the binding untouched) and a `fallback.cooldown` event is written after the row; else `alt` goes to `forward` as `fallback`. `forward` gets `onAttempt`, which cools the failed model the moment the first attempt is classified (whenever a fallback was attempted, i.e. there was something to fall to; TTL from `Retry-After`, else 5 s, capped at 60 s), so concurrent requests skip it while the fallback is still streaming. After the write: each `captured.attempts` entry writes `fallback.<reason>`; every event has `requestId`, `conversationId` and `json: { from, to, status, retry_after, tier }` (`status` and `retry_after` null for `cooldown`). The row's `served_model` is `captured.servedModel`, `request_meta.provider_kind` the answering attempt's kind, and the run price snapshot (M6.5 C3) is keyed by the answering model. `ServerDeps.cooldowns?: Cooldowns`.

From `src/events.ts`: `EventKind` gains `"fallback"`; codes `fallback.rate_limited`, `fallback.unavailable`, `fallback.unreachable`, `fallback.cooldown` (evidence.md).

From `src/dashboard/queries.ts`: `models()` gains `fallbacks: { model, count, lastReason, lastAt }[]`, the window's `kind = 'fallback'` events grouped by `json_extract(json, '$.from')` (`events_kind_at`; `lastReason` is the code without `fallback.`, taken from the row `max(at)` picks), most first. `ui/pages/models.js`: `fallbackTable(fallbacks, tz)` under a "Fallbacks" heading between the latency table and the bindings, text cells only.

## 3. Decisions not in the plan, and why

- **Candidates are yaml catalog models only.** The spec says "catalog models of the same tier"; a discovered model (M6.5) has no tier, so `ofTier` never reads the discovered lists. A tier alias can therefore only fall to models the user listed with that tier.
- **A provider's own URL falls back like `/v1`** for a tier alias (M6.5 closing fix): aliases resolve on every URL (M6.5 spec C1), so `/p/<provider>/…` with `commons-auto` goes through `route` and the binding, and a `pick:` alias there gets the same one fallback. A named or passthrough model on `/p/` is never swapped (`aliasPick` is undefined for it): "the user's call is never swapped". On a provider URL the candidates are that provider's models of the tier only (Stage 3 review): a tier whose other models all belong to other providers gives no fallback and no cooldown there (the only-candidate rule).
- **The second attempt's error goes to the client, with one attempt entry** (the plan's forward tests: "503 then 503: the client gets the second 503, attempts has one entry"). Spec §8's test paragraph says "A's error class goes to the client, two attempt events"; the plan is the later, concrete text and was built as written. The fallback's own failure is the request's error (`upstream.http_<status>` event); since the whole-branch review it also cools the fallback model (its `Retry-After`, else 5 s) through the same `onAttempt`, with no third call and no second `fallback.*` event.
- **A cooldown skip passes no fallback to `forward`** (the plan's `else` branch): the request served by the warm candidate fails as a named model would. One fallback per request, never a chain.
- **`firstByteMs` counts from the request's start**, so a request that fell back shows the time the client waited, not the fallback's own latency.
- **`forward` cancels the failed body** (`res.body?.cancel()`, fire-and-forget, its rejection ignored) rather than draining it: a drain with no timeout would let a body that never ends block the fallback forever, at the price of that one connection not being reused.
- **The cooldown is set from `forward`'s `onAttempt` callback, not after `forward` returns** (Stage 3 review): with a long streamed fallback answer, every concurrent request would otherwise still call the failed model first, and the TTL would count from the end of the stream.
- **`Cooldowns.isCool` forgets an expired entry on the read**, so the map never grows past the models that failed since the start.
- **`startCommons` gained `statusByModel`, `routing` and `cooldowns`**; the mock honours `statusByModel` on `/count_tokens` too (the count_tokens test needs a 429 there).
- **Every hand-built `Config` literal in the tests gained `routing: { fallback: true }`** (`catalog`, `compare`, `cost`, `discovery`, `llm`, `router`, `runs`, the mock helper): the type requires it.

## 4. How to test

```bash
npm test
```

Passing output ends with `Tests  671 passed (671)` (646 before this stage: 6 `fallback`, 6 `forward`, 10 `server` (7 from Task 4, 1 from the run-price fix, 2 from the Stage 3 review: A cool while B's held stream is still open; a `pick:` alias on `/p/<provider>/v1`, now with a third case: bound to another provider's model, the failed model is cooled), 1 `dashboard-api`, 1 `ui-lib` = 24, plus the M6.5 closing-fix server test that landed meanwhile = 25; the xss models view carries a `fallbacks` list; `commons.example.yaml` gained the `routing:` block its equality test demands). Also `npm run typecheck`, `npm run check` (both print nothing besides the npm banner) and `node -e "import('./src/fallback.ts')"` (prints nothing). The server test with the 2-second cooldown waits 2.1 s (its timeout is 10 s). No network.

## 5. Known limits

- **One fallback, no chain, no same-model retry.** A tier of three with two models down answers the second model's error; the third is never tried in that request (it will serve the next one, once both are cool).
- **A cooldown skip's candidate gets no fallback**: a request served by the warm candidate fails as a named model would. Its failure cools it like any fallback model's, so the next request skips to the model after it.
- **Nothing after the first byte**: a stream that dies mid-way, a 200 with a bad body, a translated non-stream body cut mid-way (`upstream.unreachable` with a status already known) stay what they were.
- **The cooldown is per process and per model name**, not per provider: the same name on two providers is one entry. A restart forgets every cooldown (by design).
- **Agent mode keys on the chat profile only**: a request with no profile is agent mode, even from a chat UI without a token.
- **The `Retry-After` of an HTTP date is read against the local clock**; a skewed clock gives the default 5 s (past) or the 60 s cap (far ahead).
- **`fallbacks` on the dashboard reads `json_extract` on every fallback event in the window** (few per hour: the sink caps 100 per code per hour); `lastReason` relies on SQLite's bare-column rule under `max(at)`.
- **The chat-mode fallback can cross kinds**, so a conversation's second request may be answered translated by an openai-kind model while the binding stays on the anthropic one; the row says so (`translated`, `provider_kind`).

## 6. What the next stage needs to know

- `Captured.servedModel` is the row's `served_model` from now on; `resolved.model` in `server.ts` is the first attempt's. Anything keyed by the answering model (price snapshot, `provider_kind`) reads `served` / `captured.servedModel`.
- `fallback.*` events ride the request's id: a conversation timeline can join them through `events_request`; the Errors page and the inbox's new codes list them by kind beside `error`, `refusal`, `auth`, `hook` and `reflection` (whole-branch review).
- `startCommons(fixture, { statusByModel: { A: { status: 429, headers: { "retry-after": "2" } } }, routing, cooldowns })`: `statusByModel` is read per call, so a test can delete an entry to "recover" a model.
- `ofTier` returns the yaml entries only; if discovered models should ever be candidates, give them a tier first (config) rather than widening `ofTier`.
