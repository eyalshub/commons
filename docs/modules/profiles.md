# Module notes: client profiles and chat mode (M6 stage 2)

Files: `src/profiles.ts`, `src/time.ts`, and the chat-mode branches in `src/identity.ts`, `src/turns.ts`, `src/context.ts`, `src/server.ts`, `src/record.ts`; config keys in `src/config.ts`. Tests: `test/profiles.test.ts`, `test/time.test.ts`, appended tests in `test/config.test.ts`, `identity.test.ts`, `turns.test.ts`, `context.test.ts`, `server.test.ts`, `replay.test.ts`. Plan: Tasks 8–10 of `docs/superpowers/plans/2026-10-22-m6-evidence-chat-dashboard.md`; M6 spec §6, §7.2, §9.1 (time zone), §12; Stage 0 notes `docs/notes/chat-clients.md`.

## 1. What it does

A request whose token (`x-api-key`, else `Authorization: Bearer`) matches a configured client profile is named by it; a `mode: chat` profile (LibreChat, Open WebUI) gets its own identity, turns, memory and side-call handling, so each chat is a conversation that reflection can read. No match, or an agent profile, is the M1–M5 path byte for byte; `require_token: true` refuses unmatched requests with a 401.
`GET /v1/models` lists aliases and catalog models for the asking format. `timezone` makes every "today" (store default `valid_from`, the CLI's and worker's dates, the reflection prompt) the configured zone's date.

## 2. What it exports, and who uses it

From `src/config.ts`: `Config` gains `clients: Record<string, ClientProfile>` (default `{}`), `require_token: boolean` (false, D4), `timezone: string` (IANA, default `Intl.DateTimeFormat().resolvedOptions().timeZone`; an invalid zone is `ConfigError` `timezone: <zone> is not an IANA time zone`), `listen_extra: string[]` (default `[]`, **read by nothing**: Stage 0 found a container reaches `127.0.0.1` through `host.docker.internal`, so the extra listener was not built), `dashboard: { thresholds: Record<string, number>; daily_spend_cap_usd: number; storage_warn_gb: number }` (defaults `{}`, 1, 10; for Stage 3). `type ClientProfile = { token; mode: "chat" | "agent"; project?; side_models: string[]; session_header? }`: `token` is `$NAME`-expanded like a provider key and must be at least 16 characters (`clients.<name>.token: must be at least 16 characters`; the masker replaces every literal occurrence of it; `""` from an unset `$NAME` passes only with `allowMissingKeys`; review round 1), `mode` defaults to `agent`, `project` to `personal` in chat mode (D3), `side_models` to `[]`, `session_header` is lower-cased at load.

From `src/profiles.ts`:
- `type Matched = { name: string; profile: ClientProfile }`.
- `matchProfile(config, headers): Matched | null`: sha256 of each inbound token (`x-api-key` and `Authorization: Bearer`, both tried, so a wrong one does not hide a right one; review round 1) against sha256 of each profile token with `timingSafeEqual`; an empty inbound token or an empty profile token never matches. Used by the server on every request.
- `ownSecrets(config): string[]`: provider keys and profile tokens, non-empty; the masker's own-secret list (`cli.ts` `storage`, `startCommons`).
- `UI_MEMORY_PATTERNS: Record<string, RegExp[]>`: `openwebui: [/<memory_context>[\s\S]*?<\/memory_context>/]`, `librechat: []` (none observed).
- `UI_TASK_PATTERNS: Record<string, RegExp[]>` (review round 1): each UI's task prompts as the newest user text, `openwebui: [/^### Task:/]`, `librechat: [/^Provide a concise, 5-word-or-less title for the conversation/]`; read by `deltaOf` in chat mode.
- `uiMemory(body, format): boolean` (not in the plan): any pattern in the system prompt (OpenAI `system`/`developer` messages, Anthropic `system`). The server sets `request_meta.ui_memory` from it in chat mode only.

From `src/time.ts`: `todayIn(timeZone, now?): string`, `YYYY-MM-DD` in that zone. `cli.ts` builds every `today` closure from it (serve's context, the worker's save and reflect deps and so `maintain`, `memory add`) and passes it as the `MemoryStore`'s 4th parameter `today?: () => string` (default: the UTC date of `now()`), which the store uses for a missing `valid_from` in `insert` and `supersede`.

From `src/identity.ts`:
- `chatKey(system, tools, firstPersonText): string`: sha256 hex of `canon(system) 0x1f canon(tools) 0x1f text` (a string system normalised to one text block, as `conversationKey`).
- `firstPersonText(body): string` (not in the plan): `personText` of the first `user` message, `""` when none.
- `identify(headers, body, format, profile?)`: no profile or an agent profile → unchanged. Chat mode: session id from `profile.session_header` (source `chat_header`), else `x-claude-code-session-id` / `session-id` (`session_header`), else none (`chat`); **`metadata.user_id` is never read** (LibreChat puts its 24-hex user id there and in `user`). `conversationKey` is the `chatKey` always; `conversationId` = `cv_` + sha256(session id ?? chat key). `project` = `x-commons-project` (`header`), else the profile's project (`profile`); the working-directory line is not read. `Identity` gains `source` values `chat` / `chat_header`, `projectSource` `profile`, and `firstTextHash?`.

From `src/turns.ts`: `deltaOf(body, format, chat?: { model; sideModels })`: without `chat` unchanged. With it: `side_call` when `model ∈ sideModels`, or when the newest user message's person text matches any of `UI_TASK_PATTERNS`; otherwise the tool-carrying classification (`user_text`, `tool_results`, `continue`) whether or not the body has tools.

From `src/context.ts`: `applyContext` args gain `chat?: boolean`; with it the retrieval gate "the body has tools" becomes "the delta is not a side call". Everything else is unchanged.

From `src/server.ts`: `SIDE_CONVERSATION = "cv_side"`; `modelList(config, catalog, format)`: aliases then catalog models, de-duplicated, each kept only when `catalog.resolve(name, format)` succeeds (for both formats, review round 1) and is not an OpenAI client on an anthropic-kind provider; OpenAI shape `{ object: "list", data: [{ id, object: "model", owned_by: "commons" }] }`, Anthropic shape (when `anthropic-version` is sent) `{ data: [{ id, type: "model", display_name: id }], has_more: false }`. `GET /v1/models` answers it with no row and no provider call.

Server flow additions (M7 Stage 5: `POST /v1/hooks/claude-code` sits behind the same token check and additionally needs the matched profile to be `mode: agent`, else 401 `auth`; `server.md` §2): `matchProfile` first (after `/health`); `require_token` and no match → 401 `auth` in the route's format (else Anthropic when `anthropic-version` is sent, else OpenAI) plus one event `{ kind: "auth", code: "auth", owner: "client" }`, no row. In chat mode, after `identify`: `deltaOf` with the profile; a side call gets `sideIdentity` (the identified conversation when it already exists, else `cv_side` with key `cv_side` and no session id), no `applyContext`, no `x-commons-context` header, `purpose: "side"`, no turn; a main request gets `identity.firstTextHash = sha256(store.mask(firstPersonText(body)))` and `applyContext(..., chat: true)`. Every row's `request_meta.profile` is the matched name (agent profiles too), `ui_memory` as above. `RecordStore.write` adds `first_text_hash` to the `conversation_meta` insert (first client row wins, as before).

## 3. Decisions not in the plan, and why

- **Task prompts are side calls in chat mode** (Stage 0 consequence 2, decided in the stage brief; per UI since review round 1): a newest user message matching `UI_TASK_PATTERNS` is a `side_call` on any model. Open WebUI sends its titles, tags, follow-ups and the web-search "Respond to the user query…" call as `### Task:` prompts, on the chat model unless its Task model is set; the last one carries tools and would otherwise open a person turn with search results as its text. LibreChat's title prompt starts `Provide a concise, 5-word-or-less title for the conversation`; without the pattern each title opened its own conversation, got memory and could be reflected into `personal`. A `titleModel` / Task model on a side name stays recommended (it also keeps titles off the chat model), no longer required.
- **`makeJudge(own, model, today)`** (review round 1): the judge prompt's "Today is" follows `timezone` too; `cli.ts` passes `todayIn(config.timezone)`. `test/memory-save.test.ts`'s existing makeJudge test gained the third argument.
- **A side call joins an existing conversation only.** With Open WebUI's chat-id header the side call's conversation id is the chat's, but if the chat has no row yet (its first title can arrive before its first answer is recorded) it goes to `cv_side`: §6.4 says a side call never creates a conversation, and creating the chat from a title row would also give it the title's `first_text_hash`. The existence check is one `select`; a throw there sends the call to `cv_side`.
- **Side calls skip `applyContext` entirely**, history re-insertion included (context.md §5 notes that agent side calls get re-insertion). §6.4 says a side call gets no memory, and attribution must happen before `ensureConversation` could create a conversation for it. They therefore carry no `x-commons-context` header.
- **Attribution happens inside the identity step**, before routing, so `commons-auto` on a side call binds `cv_side` or the chat, never a stray conversation; `identity_ms` includes it.
- **`firstTextHash` is set by the server**, not `identify`: the hash is of the masked text and `identify` has no masker. Hence `firstPersonText` is exported.
- **The auth check runs on every path but `/health`**, before routing, so `/v1/models` and unknown paths are 401 too when `require_token` is on (no route probing). The event kind is `auth` (an `EventKind` since Task 2) with code `auth`.
- **`UI_MEMORY_PATTERNS` are checked for every chat profile**, not matched to the profile's name: profile names are the user's choice.
- **`MemoryStore.supersede`'s default `valid_from` uses `today` too**, not only `insert`'s (§9.1: every "today").
- **Config literals in older tests gained the five new fields** (type-only, no behaviour): `test/catalog.test.ts`, `compare.test.ts`, `cost.test.ts`, `llm.test.ts`, `router.test.ts`, `runs.test.ts` (and `side_models: []` in `runs.test.ts`'s `withToken`), plus `test/helpers/mock-upstream.ts` (`clients`, `requireToken` options; `ownSecrets(config)` for the store). No assertion of an M1–M5 test changed.
- **Fixture loader**: the Stage 0 captures (`test/fixtures/chat-*.jsonl`, `{ seq, url, headers, body, note }`) are posted in order by `replayChat` in `test/replay.test.ts` with the profile's token (Bearer for `/v1/chat/completions`, `x-api-key` for `/v1/messages`). The LibreChat run rewrites lines whose note starts with `side` to `commons-task` (the README's `titleModel`); the Open WebUI run posts them as captured, and a second LibreChat run (review round 1) posts them as captured too, with memory on, and expects the same shape with no memory in any title call.

## 4. How to test

```bash
npm test
```

Passing output ends with `Test Files  27 passed (27)` and `Tests  491 passed (491)` (474 before the stage: Task 8 adds 6, Task 9 adds 10, review round 1 adds 1). `npm run typecheck` and `npm run check` print nothing after their header. Import check: `node -e "import('./src/profiles.ts').then(()=>import('./src/time.ts'))"` exits 0. The two replay tests show the whole behaviour: LibreChat → `side A side A A A A side B side B` (titles in `cv_side`, chat A 5 turns with regenerate and edit, chat B on the Anthropic endpoint 2 turns), Open WebUI → 4 chats, side calls in `cv_side` until the chat-id header, then in their chat; the claude-code fixture gives identical forwarded bytes, rows and turns with both profiles configured.

## 5. Known limits

- §6.2 splits and collisions without a per-chat id (LibreChat always): an edited first message starts a new conversation; two chats with the same opening words are one; a dated system prompt splits daily; in Open WebUI the key includes its tool list, which changes when memory or web search is toggled. Regenerate is a second turn with the same text, and a repeated short text gets no memory block (context.md §5).
- Side calls with folded history (LibreChat titles, Open WebUI without the header) all land in `cv_side`, one conversation shared by every profile; its `conversation_meta.profile` is whichever profile wrote first, so per-profile side cost must be read from `request_meta.profile`.
- Task prompts are recognised by their opening words: a UI version that rewords its title or task prompt needs a new pattern in `UI_TASK_PATTERNS` (until then each such call opens a stray conversation, as LibreChat's did before review round 1). A person message that starts with exactly those words is treated as a side call.
- In Open WebUI's non-native web-search mode the answer call is a `### Task:` side call: the answer shown to the user is recorded with `purpose = side` and no turn, so reflection does not see it. With native tool calling (the README's setup) search runs as a tool loop of the turn.
- Web results reach reflection as `TOOL` lines (memory-planting risk; README says so).
- A 401 is sent without reading the request body, as the 404 is.
- `uiMemory` tests the JSON text of the system prompt, so a UI that changes its marker needs a new pattern; LibreChat's memory feature was never seen (no pattern).
- `listen_extra` is refused when non-empty (M6 closing fixes: `ConfigError` `listen_extra: not supported: a container reaches 127.0.0.1 via host.docker.internal; see README`); a machine where a container cannot reach `127.0.0.1` has no supported path yet.

## 6. What the next stage needs to know

- Chat rows: `request_meta.profile` (every matched request), `requests.purpose = 'side'` on `origin = 'client'` rows (agent rows keep NULL), `request_meta.ui_memory`, `conversation_meta.profile` / `first_text_hash` / `project_source = 'profile'`. `cv_side` (`SIDE_CONVERSATION`) has no turns and is never picked by reflection; dashboards should show it apart, not as a chat.
- `request_meta.identity_source` gains `chat` and `chat_header`; `conversation_meta.project_source` `profile` (the check constraint already allowed it).
- The dashboard is loopback-only and never mounted elsewhere; nothing listens on `listen_extra` (a non-empty one is a `ConfigError`).
- `Config.dashboard` defaults are in place (`daily_spend_cap_usd` 1, D5).
- Compare chats per profile with `request_meta.profile`; `first_message_collisions` and `conversation_splits` (§6.2) read `conversation_meta.first_text_hash` and `turns.prompt_text`.
