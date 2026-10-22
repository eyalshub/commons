# Module notes: context injection

Files: `src/context.ts`; wiring in `src/server.ts`, `src/cli.ts`, `src/record.ts` (`ensureConversation`), `test/helpers/mock-upstream.ts`. Tests: `test/context.test.ts`, the last two tests of `test/server.test.ts`, the last test of `test/replay.test.ts`. Plan: Task 6 of `docs/superpowers/plans/2026-10-20-m2-memory.md`; spec §9 step 4 and §10.4.

## 1. What it does

`applyContext` gives the forwarded copy of a request its memory. First it puts back every block Commons injected earlier in the conversation, into the user message of its own turn, byte for byte. Then, only when the request opens a turn, it retrieves up to `limit` memories for the newest person text.
Retrieval is raced against 300 ms and fails open. A turn's block is computed once and stored in `context_blocks`; an empty block is stored too, so the turn is not searched again. The block never goes into `system`.
The server calls it between `deltaOf` and `forward`, sends the provider `ctx.body`, sets `x-commons-context`, and records the client's own body plus `delta.context`.

## 2. What it exports, and who uses it

From `src/context.ts` (all four used by the server; tests use all four):

- `type ContextDeps = { db, store: MemoryStore, embedOf: EmbedOf, limit, timeoutMs, today: () => string, log: (e: TypedError) => void }`.
- `type ContextStatus = "ok" | "empty" | "cached" | "timeout" | "error" | "skipped"`; `type ContextResult = { body, header, status, items: string[] }`. `header` is `memory=<items.length>; status=<status>`.
- `turnKey(personText): string`: sha256 hex.
- `renderBlock(items: MemoryHit[], today): string`: the opening tag with its fixed `note`, then one line per item: `- [<kind>, since <valid_from>, shared by <recorded_by>] <title>: <content>`. `since` is left out for a scheduled row whose `valid_from` is after `today`; that row ends with ` (from <valid_from>)` instead. `shared by` appears only when `recorded_by` is set (null is the user), XML-escaped like the content. `title: content` is cut to 300 characters, then XML-escaped (`escapeXml` from `memory/prompts.ts`, now exported). Then the closing tag.
- `withBlock(message, block, format): unknown`: a copy. Array content gets `{ type: "text", text: block }` appended; string content gets `"\n\n" + block`. Both formats spell a text part the same way, so `format` does not change the result.
- `applyContext(deps, { body, format, conversationId, project, delta, endpoint }): Promise<ContextResult>`. Behaviours 1–6 of the plan:
  1. Every `user` message with person text whose `turnKey` has a stored non-empty block gets `withBlock`. This always runs.
  2. `skipped` for `count_tokens`, a body with no `tools`, or a delta that is not `user_text`.
  3. Newest user message (after trailing `system` messages): a stored row means `cached`, with the stored `item_ids`. If an earlier user message in the body has the same person text and no stored row, the status is `skipped` and nothing is stored (see §3). Otherwise the query is `delta.text` masked with `store.mask` (it may go to the embedding provider; masked before the cut), or head 1,000 + `\n` + tail 1,000 when longer than 2,000. It goes to `searchMemories` raced against `AbortSignal.timeout(timeoutMs)`. A timeout means `timeout` with nothing stored. Otherwise the block (empty when there are no hits) is stored with `insert … on conflict do nothing` and read back. An empty block means `empty`; a non-empty one is appended and the status is `ok`.
  4. `project` goes to `searchMemories` unchanged; `null` and `_unassigned` scope to global rows only (the store's `scope`).
  5. Any throw means `error`, logged as `{ code: "context.failed", owner: "commons", retry: "never", message }`, with the body as it was after step 1.
  6. Header as above.

- M6 stage 2: `applyContext` args gain `chat?: boolean` (the server passes it for a `mode: chat` profile): retrieval's "the body has tools" gate becomes "the delta is not a side call", so a chat UI's toolless turn gets memory. The server never calls `applyContext` for a chat side call (profiles.md §3).
- `REQUEST_EMBED_MS = 200` (M5 Task 9, D3): the request-path embedding deadline inside the 300 ms context budget; `serve` (`cli.ts`) passes it as `embed`'s `timeoutMs`.

From `src/record.ts`: `RecordStore.ensureConversation(identity, at): string | null` inserts the conversation row with `request_count 0` when missing. The coalesce rule for `project` is the same as in `write`. It returns the stored project.

`ServerDeps.context?: ContextDeps`. `startCommons(fixture, { memory?: { enabled, seed?, embedOf? } })` builds a `MemoryStore` on the same db and seeds it, embedding `title\ncontent` when `embedOf` is given. It returns the store as `memories`; its clock is fixed at `2026-10-21`.

M6 stage 1b (Task 5):

- `ContextResult` gains `candidates: { memoryId, rank, score, cosine, keyword, injected }[]` and `lostRace: boolean` (non-enumerable, like `contextMs`). A fresh retrieval gives every hit and below-floor row, rank from 1; a lost `context_blocks` insert gives the winner's ids with rank only (score 0, cosine and keyword null, injected true) and `lostRace` true; cached, skipped, timeout and error give `[]` and false. The server writes them with `RecordStore.writeContextItems(requestId, items)` after `write` and sets `request_meta.lost_race`.
- `applyContext` searches with `withBelowFloor: true` and the conversation id; injection uses only hits without `belowFloor`, so block bytes are unchanged.
- `requestEmbedOf(own, { provider, model }): EmbedOf` — `serve`'s request-path embedder: `embed` with `REQUEST_EMBED_MS`, recorded in the conversation it is given (`own.conversationId`, `cv_commons`, without one).
- From `src/memory/search.ts`: `EmbedOf = ((text, conversationId?) => Promise<Float32Array | null>) | null`; `MemoryHit` gains `keyword?: number` and `belowFloor?: true`; `BELOW_FLOOR_KEEP = 8`; `searchMemories(store, embedOf, { query, project, limit?, withBelowFloor?, conversationId? })` — unchanged without `withBelowFloor`; with it, the same hits followed by up to 8 rows with cosine under `COSINE_FLOOR`, highest cosine first, scored the same way. Keyword-only search returns no below-floor rows.

## 3. Decisions not in the plan, and why

- **`ensureConversation` before `applyContext`.** `context_blocks.conversation_id` references `conversations(id)`, and `node:sqlite` enforces foreign keys by default. On the first request of a conversation the row does not exist until `write`, after the response. Without the row the block could not be stored, and the next request of the turn would search again and could carry different bytes. The server creates the row first; `write`'s upsert then counts the request, so `request_count` stays right. The project passed to retrieval is the stored one, resolved at the first request (spec §9 step 2), not the current request's guess.
- **`context` is optional on `ServerDeps`.** Injection runs when `config.memory.enabled` and `context` are both set. M1 callers that build a server without memory work unchanged.
- **`startCommons` defaults `memory.enabled` to `false`.** Its fixture config said `true`. With injection wired, that would have put a header and a `context_blocks` row on every M1 test. Off by default, every M1 test runs exactly as before.
- **The replay assertion differs from the plan's literal wording.** The plan says `cache_read` is identical on every request except seq 2 and 7. That cannot hold: the block re-inserted into turn A's message is cached prefix, so `cache_read` grows by its size on every later request. The property that matters is that nothing extra is written or re-sent. So the test asserts that `usage_input` and `cache_write` are identical, and `cache_read` is never lower, on every request except 2 and 7. It also asserts that turn A's message is byte-identical in every forwarded Sonnet request, turn B included. Seq 3's share is ≥ 0.9 in both runs, and seq 2 and 7 carry a larger `usage_input` with memory on. The test keeps the plan's name.
- **`new MemoryStore(db, (t) => store.mask(t))`, not `store.mask`.** The plan's form passes an unbound method, which loses `this`.
- **Concurrent first requests of one turn.** The insert is `on conflict do nothing`, then the row is read back, so the loser of a race carries the winner's bytes.
- **The scheduled render.** A scheduled row reads `- [fact] Release train: weekly (from 2026-11-01)`, with no `since` before a date that has not come. `today` is how `renderBlock` tells a future date from a due-but-not-yet-promoted one; a due row renders as `since`.
- **No log line on timeout.** The header and `delta_json.context.status` record it; the plan logs only `error`.
- **A repeated person text with no stored block is `skipped`** (review round 1). Spec §9 step 4 says a turn whose first request got no block stays without one, and that turn shares its key with every later turn of the same text. The status is `skipped`, not `empty`, because nothing is searched and nothing is stored.
- **`REQUEST_EMBED_MS` lives in `context.ts`, not `cli.ts`** (M5 Task 9, approved by the manager). The plan put it in `cli.ts`, but importing `cli.ts` runs its command dispatch and exits, so the test could not import it from there. `serve` imports it from here; it belongs next to the 300 ms budget it fits inside.
- **`ensureConversation` is inside the fail-open envelope** (review round 1). A database throw there (`SQLITE_BUSY` while the CLI writes) is logged as `context.failed`. The client's body is forwarded unchanged, with the header `memory=0; status=error`.

- **Tests updated on purpose (M6 review point 3):** `test/context.test.ts` "embedOf = embed(…, { timeoutMs: REQUEST_EMBED_MS }) against a provider that never answers: applyContext with a 300 ms budget gets keyword hits, status ok, block injected" now builds its embedder with `requestEmbedOf` and asserts the failed embedding row in the client's conversation (`origin commons`, `purpose embedding`) and none under `cv_commons`. It is the only one: no test in `server.test.ts`, `replay.test.ts` or `cli.test.ts` configures `memory.embedding`, so no `seq` or `request_count` assertion changed.
- **`requestEmbedOf` lives in `context.ts`**, beside `REQUEST_EMBED_MS`, so `serve` and the tests use the same binding (`cli.ts` cannot be imported).
- **`MemoryHit.keyword` is optional in the type** (see `evidence.md` §3).

## 4. How to test

```bash
npm test
```

A passing run ends with `Test Files  18 passed (18)` and `Tests  237 passed (237)` at this stage (256 after the M2 closing review): 16 new (12 in `context`, 3 in `server`, 1 in `replay`), 221 before this stage. Also run `npm run typecheck` and `npm run check`; both print nothing past the npm banner. The import check must print nothing and exit 0:

```bash
node -e "import('./src/context.ts')"
```

## 5. Known limits

- **The turn key is the person text, not the turn.** Two turns with the same text in one conversation ("continue", "yes") share a key. If the first got a block, the second is `cached` with it, not a fresh search. If the first got none (timeout, error, or memory switched on later), the second is `skipped` and stays without one too: storing a block then would re-insert it into the first turn's message and break the cached prefix. Either way the bytes stay stable; the cost is that a repeated text never gets fresh memories. Spec §9 step 4 keys on the text by design.
- **Request-path embeddings are rows of the client's conversation** (M6): each takes a `seq` (before the client's row of that request, when it finishes first) and counts in `request_count`, so a conversation's `seq` no longer counts client requests only. Maintenance's saves stay under `cv_commons`.
- **Below-floor candidates are capped at 8 and exist only with a vector**: keyword-only retrieval (no embedder, or a missed 200 ms) records only its hits.
- **The request-path embedding has 200 ms of the 300 ms budget (D3, M5).** `serve` passes `REQUEST_EMBED_MS` as the `embed` timeout, so a slow embedder (a remote one, often) returns `null` in time and `searchMemories` answers from keywords: status `ok` with keyword hits, not `timeout`. Each miss is logged `commons.embed_failed` and written as an `upstream.timeout` error row in the conversation it served, so a remote embedder that is always slow adds one error row per searched turn. A local embedder (Ollama) keeps vector search.
- **The 300 ms deadline stops the wait, not the work.** On timeout the embedding call keeps running until its own 200 ms timer (set in `serve`). The FTS query and the vector scan are synchronous and cannot be interrupted, so a huge store blocks the event loop for as long as it takes.
- **`ensureConversation` can leave a row with `request_count 0`** when the handler dies between it and `write`. `forward` does not throw, so this needs a crash. The row is harmless to `cost` (no requests), but it shows in a listing of conversations.
- **History re-insertion runs on agent side calls and `count_tokens` too** (a chat-mode side call skips `applyContext` entirely) (behaviour 1, "always"). A side call whose user message repeats a turn's exact person text gets that turn's block. A token count of a turn whose block exists counts it, which matches what is sent.
- **The block is appended after the client's last content block**, so it sits after any `cache_control` breakpoint on that block. On the turn's first request it is uncached input; it is cached from the next request on.
- **`context_blocks` is never pruned.** One row per turn per conversation, kept for as long as the conversation exists.

## 6. What the next stage needs to know

- `serve` builds the `MemoryStore` once, as `context.store`. Task 7's CLI commands open their own on the same file. Build `SaveDeps` from the same `own` deps (`COMMONS_CONVERSATION`, the shared `log`).
- `x-commons-context` is set with `res.setHeader` before `forward`; Node merges it into `forward`'s `writeHead`. Error replies before step 4 (400, 404, 413) carry no header.
- `delta_json` gains `context: { status, items }` only when injection ran. `TurnTracker.apply` still gets the plain delta, so turn inference is unchanged.
- To test with memory, call `startCommons(fixture, { memory: { enabled: true, seed } })`. Seed rows need words the query shares (FTS is the only signal without `embedOf`). The project comes from `x-commons-project` or the system prompt's working directory (`sync-tools` in the replay fixture); a `null` project sees global rows only.
- Removing or editing a memory does not change blocks already stored for past turns. That is deliberate (cache stability), but a removed memory's (already masked) text stays in `context_blocks` until the conversation is deleted. `commons memory remove` (Task 7) may want to say so.
