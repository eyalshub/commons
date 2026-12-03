# Module notes: router

Files: `src/router.ts`; changes in `src/server.ts` (step 3), `src/catalog.ts` (`has`, the kind filter), `src/record.ts` (two columns), `test/helpers/mock-upstream.ts` (`startCommons` options). Tests: `test/router.test.ts`, `test/server.test.ts` (6 appended), `test/catalog.test.ts` (3), `test/record.test.ts` (1). Plan: Tasks 1–2 of `docs/archive/plans/2026-10-21-m4-routing-and-compare.md`; spec §9 step 3, §11, §4.

## 1. What it does

A request for `commons-auto` binds its conversation to one model (`conversations.bound_model`, `bound_at`) and stays there while the model is in the catalog and the binding was used within 24 hours; each use slides `bound_at`.
Otherwise it binds the alias's pick with a compare-and-set, so two first requests (or two processes) end on one model; a re-pick to a different model sets `switched_from` on the row.
Every other model name resolves statelessly through the catalog, as before; a database error in the binding fails open to that stateless pick.

## 2. What it exports, and who uses it

From `src/router.ts`:
- `AUTO_ALIAS = "commons-auto"`, `BINDING_TTL_MS = 86_400_000`.
- `type Routed = { resolved: Resolved; switchedFrom: string | null }`.
- `bind(db, conversationId, old: string | null, model, now): string`: `update … set bound_model, bound_at where id = ? and bound_model is old`, then returns `bound_model` read back (the winner's when this caller lost).
- `UNBIND_STATUSES` (400, 401, 402, 403, 404) and `unbindFailed(db, conversationId, model, status): boolean` (2026-12-03): sets `bound_model` and `bound_at` to null when `model` is still the bound model and `status` is in the set; true when it changed the row. The server calls it after `forward` for a `commons-auto` request (not an `@read` one) that failed, with the model that answered, and logs `route.unbound` (`owner: provider`). Why: a 4xx has no fallback and the binding is sticky, so one model that rejects the chat's requests (no credit, a parameter it refuses, gone) failed every turn for 24 h (live data: 6 × 401, 5 × 400, 4 × 404 in single conversations, 2026-11). 429 and 5xx keep the binding: they are transient and the tier fallback covers them. The client still gets the failed answer once; the next request picks again, and a random ladder pick may draw the same model (no memory of the failure beyond the cooldown).
- `route(db, catalog, { name, format, conversationId, now }): Routed`: a non-auto name → `catalog.resolve`, no database access. `commons-auto`: reads the binding (throws `conversation <id> not found` when the row is missing); keeps it when set, `catalog.has` it and `now − bound_at ≤ BINDING_TTL_MS` (slides `bound_at`, returns `source: "alias"`, `requested: "commons-auto"`); else binds `catalog.resolve(name, format)`'s pick; a lost race keeps the winner. `switchedFrom` = the previous `bound_model` when set and different from the new one. A `CatalogError` from the pick propagates.

Used by `server.ts` step 3: for `body.model === AUTO_ALIAS` it calls `store.ensureConversation(identity, at)` then `route(store.db, …)`; a `CatalogError` is the existing 400 `model_unresolved`; any other throw is logged `{ code: "route.binding_failed", owner: "commons", retry: "never", message }` and the request goes on with `catalog.resolve`. The row gets `switchedFrom`. Compare (stage 3) uses `catalog.resolve`, not `route`: it never touches a binding.

Also in this stage: `RequestRecord.switchedFrom?` / `compareGroup?` (absent = NULL) → `requests.switched_from` / `compare_group`; `Catalog.has(model)`; the `pick` kind filter (D2, see config-and-catalog.md). M5 stage 3: the filter became a preference (native first, else translated for Anthropic clients), and `route` keeps an OpenAI-kind binding for an Anthropic client (translated); only an OpenAI client on an Anthropic-kind binding gets the stateless pick (D1 = A).

M7 Stage 3 (fallback.md): `route` is unchanged, but the server may serve a `commons-auto` request by another model of the tier when the bound model is cool (a recent 429 / 5xx / no connection while the tier had a warm candidate): the binding is neither moved nor slid differently (`route` already slid `bound_at`), the row's `served_model` is the candidate and `switched_from` stays NULL, and one `fallback.cooldown` event says so. The bound model comes back when its cooldown ends (at most 60 s). A fallback after a failed first attempt leaves the binding alone the same way.

Image input (2026-11-18): after any `commons-auto` pick (plain `route`, M11 or the ladder), a request with an image part in any message (`hasImage` in `classify.ts`: OpenAI `image_url`, Anthropic `image`) whose pick does not see images (`catalog.sees`) is served by `catalog.seeing(format, { tier, family, rung, capped })[0]` (the smart tier, else the alias's `pick`; the ladder's family and rung when the pick was a ladder one; `capped` when today's spend is at or over `routing.daily_cap_usd`, so the swap is never to a stronger tier or rung on a capped day; with `routing.ladder` on, only a model with family + rung, at the same or nearest higher rung of the chat's family); the row's `switched_from` is the text-only pick and the binding is not moved, so every later turn of the chat (the UI resends the image) is switched the same way. No vision model in the catalog → the pick is kept (today's 404). A named model is never swapped. Under `routing.ladder` the swap keeps to the chat's family, at its rung or the nearest higher one; `route_decisions` keeps naming the bound model, as with an M7 fallback, and the request rows' `served_model` / `switched_from` show the swap. A reflection `route_outcomes` row's `model_graded` is the `served_model` of its chunk's last client request, so a chunk that ends on an image turn names the vision model; the Routing page's ladder table still groups by the first decision's model (shortcut: those image turns count under the bound model's row there; filter on `switched_from` if that skews it). Why: chats bound to `deepseek/deepseek-v4-pro` by explore got 404 "No endpoints found that support image input" from OpenRouter. Tests: `test/server.test.ts` (image part; over the cap and with the ladder on no swap outside them), `test/catalog.test.ts` (`seeing`).

- OpenClaw Stage B1.5 (2026-11-25): `readAgentAsked(body): boolean`: true when the last user message (string or text parts) has `@read` as a word of its own (any case; `me@read.com` does not count) or a `/projects/` path. `server.ts`: with `routing.read_agent` set to a catalog model, a chat profile's `commons-auto` request (not a side call) that asks for it goes to that model for this message only, `requested: commons-auto`; the binding is not read or written, so the next untagged message gets the chat's usual pick. No tier fallback for that message (`server.ts` `agentRouted`): an unreachable read agent is an error to the client, never a chat model that would invent tool results (found live 2026-11-25: the gateway was down and `glm-5.3` answered with a made-up `ls`). The write agent is never a target (the user's manual switch is the approval, Stage B spec §3). Tests: `router.test.ts` "readAgentAsked: ..." (2), `server.test.ts` "routing.read_agent: ...", `config.test.ts` "routing.read_agent ...".

## 3. Decisions not in the plan, and why

- **An unconfigured `commons-auto` binds nothing new.** When `commons-auto` is not an alias in the config and the conversation has no live binding, `resolve` passes it through to `defaults.<format>`; `route` returns that `Resolved` without writing `bound_model` (one line: `pick.source === "passthrough"`). Binding it would store a name that is not a model and re-bind it on every request. A conversation already bound to a model still in the catalog keeps it (see §5).
- **A binding with `bound_model` set and `bound_at` NULL is treated as expired** (re-picked). Only a hand-edited row can look like that.
- **`startCommons` also takes `db`** (besides the plan's `aliases` and `models`): the two "restarted server" tests need a second server on the first one's database.
- **`test/cost.test.ts`'s row fixture gained `switched_from: null, compare_group: null`**: `RequestRow` grew two fields, so the literal no longer typechecked.
- **The kind-filter message is used for every pick failure** (M4), including a tier with no model at all. Since M5 an Anthropic client's failure means the tier is empty (`aliases.commons-deep: no catalog model with tier deep`), and only an OpenAI client's names its format (`… with tier balanced for openai clients`).

## 4. How to test

```bash
npm test
```

Passing output ends with `Tests  338 passed (338)` (7 router, 3 catalog, 1 record, 6 server new in this stage). Also `npm run typecheck` and `npm run check` (both print nothing besides the npm banner) and `node -e "import('./src/router.ts')"` (prints nothing). No network.

## 5. Known limits

- **A lock can stall the request for up to 5 seconds (carried 5a).** The binding is one or two small synchronous writes on the request path; another process holding the database lock makes `node:sqlite` wait its busy timeout (5 s) before `SQLITE_BUSY`. That error then fails open (`route.binding_failed`, stateless pick), so the client still gets an answer, but late. Fixing the wait needs async sqlite or WAL.
- **Fail-open can serve a different model than the binding.** When the binding throws, the stateless pick (first-of-tier today) serves the request and the row has `switched_from` NULL even if the conversation is bound to another model; the binding itself is unchanged.
- **Native first, translated only for Anthropic clients (D2 = A, D1 = A).** A `pick` alias takes the first model of the tier whose provider kind equals the client's format; when none, an Anthropic client gets the first of the tier (translated), an OpenAI client gets 400 `model_unresolved` (`… for openai clients`). A `model` alias is not filtered: an Anthropic-kind model named for an OpenAI client is a 400 `format_unsupported` in `server`.
- **An OpenAI client on a conversation bound to an Anthropic-kind model gets the stateless pick (D1 = A).** `route` serves `catalog.resolve(name, "openai")` and leaves `bound_model`/`bound_at` as they are: no slide, no re-bind. An Anthropic client on an OpenAI-kind binding keeps and slides it, translated. A conversation first bound by an Anthropic client to a translated model stays on it even after a native model joins the tier, until the binding expires.
- **A binding is never cleared, only re-picked.** Removing `commons-auto` from the config leaves `bound_model` in place, and `route` checks the binding before the alias: a conversation bound to a model still in the catalog keeps being served by it (sliding, `source: "alias"`). Only new, expired or removed-model conversations pass `commons-auto` through to `defaults.<format>`.
- **A 400 for `commons-auto` leaves a conversation row.** `ensureConversation` runs before `route`, so a D2 `CatalogError` (400 `model_unresolved`) leaves the conversation with `request_count 0` and no request row.
- **`count_tokens` slides the binding too.** A `/v1/messages/count_tokens` call for `commons-auto` routes like a message, so it keeps a binding alive and can be the request that binds it.
- **Only `commons-auto` binds (D4).** Any other alias is a stateless lookup on every request.
- **A cool bound model is skipped, never re-bound (M7).** `served_model` can differ from `bound_model` for up to 60 s with `switched_from` NULL; the `fallback.cooldown` event on the row is the only trace.
- **A lost race keeps the winner's model**; when that model is not in this process's catalog (two processes with different configs), this process re-picks over it, and the two can keep re-binding each other.
- **`bound_at` is compared with `Date.parse`** on the ISO strings the server writes; a clock that goes backwards makes the idle time negative, which keeps the binding.

## 6. What the next stage needs to know

- Compare rows (`origin = 'commons'`, `purpose = 'compare'`) set `compareGroup` on `RequestRecord`; `store.write` puts it in `compare_group`. They must not call `route`.
- `Catalog.has(name)` is the exact-entry check; `resolve` of a `pick` alias depends on `format` (native first), so a caller resolving `commons-auto` for compare gets the format's preferred pick.
- `route.binding_failed` is the log code to grep for when a `commons-auto` conversation looks unbound.
- `startCommons(fixture, { aliases, models, db })`: extra aliases are merged over `sonnet`, extra models are appended after the three base models (none is `balanced`), and `db` reuses a database across a "restart".

## M11 additions

`recordDecision(db, d)` and `latestDecision(db, conversationId)` over `route_decisions` (schema 5). `route()` is unchanged; for `commons-auto` chats with `routing.smart` the server calls `smartRoute` (smart-route.md), which decides the tier and binds through the same `bind()` compare-and-set, falling back to `route()` on any error.

## Routing ladder additions (Task 5, 2026-11-18)

- `RouteDecision` gains optional `family?: Family; score?: number | null; rung?: Rung; pool?: string[]; pick?: "random" | "only" | "stepped_up"; classifierModel?: string; classifierPrompt?: string` (§6.2). `recordDecision` writes them into the schema 6 columns (`pool` as a JSON array, every absent field NULL, so an M11 decision writes exactly what it did before). `latestDecision` reads them back: a row with `rung` NULL (M11) returns the M11 shape with no ladder keys; a ladder row returns all of them (`classifierModel` / `classifierPrompt` only when set; `score` null on cap, rules and upgrade rows). Test: `test/router.test.ts` "recordDecision round-trips ladder fields".
- Smart-route reads `latestDecision(...).rung` to tell a ladder binding from an M11 one (smart-route.md).
