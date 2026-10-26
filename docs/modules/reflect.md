# Module notes: reflect

Files: `src/memory/reflect.ts`, `src/memory/prompts.ts` (reflection prompt). Tests: `test/reflect.test.ts`. Plan: Tasks 2 and 3 of `docs/superpowers/plans/2026-10-21-m3-reflection.md`; spec §10.5 (all), §10.3, §4, §16. M10 Stage 1b (chunked reflection): `docs/superpowers/plans/2026-10-26-m10-memory-v2.md`, Stage 1b.

## 1. What it does

`buildTranscript` turns a conversation's unreflected turns into `USER:` / `ASSISTANT:` / `TOOL <name>:` lines, read only from columns that are already masked, in turn-aligned chunks of at most 12,000 characters, at most four per call (M10 Stage 1b); only a single turn longer than a chunk is cut.
`reflectionPrompt` puts the §10.5 rules in the system text and the transcript, XML-escaped, inside `<transcript>` in the user message.
`parseReflection` reads the model's reply tolerantly and checks each memory, so a reply that cannot be read is `ok: false`, never an empty success.
`reflectConversation` runs one pass: the chunks, one ask per chunk (one JSON-only retry each), save each memory through `saveMemory`, then one `reflection_runs` row and the watermark in one transaction; every failure is counted as one. A conversation with more than four chunks is finished by the next passes, each continuing after the last chunk the previous one asked.

## 2. What it exports, and who uses it

From `src/memory/reflect.ts` (all used by the reflection pass, Task 3):
- `type Transcript = { text: string; fromTurn: number; toTurn: number; turns: number }`.
- `buildTranscript(db: DatabaseSync, conversationId: string, afterTurn: number): Transcript | null`: turns with `idx > afterTurn` by `idx`; per turn `USER: ` + `turns.prompt_text`, then per `origin = 'client'` request of the turn (by `seq`) `ASSISTANT: ` + its reply text (skipped when empty or `response_json` is null) and `TOOL <name>: ` + `result_text` for each of its `tool_calls` rows (insertion order). USER and ASSISTANT texts cut to 2,000 characters; a whole over 12,000 becomes head 4,000 + `"\n…\n"` + tail 8,000. `null` when no turn is after the watermark.
- `type ReflectedMemory = { kind: MemoryKind; title: string; content: string; valid_from?: string }`.
- `type Parsed = { ok: true; memories: ReflectedMemory[]; invalid: number } | { ok: false }`.
- `parseReflection(text: string, max: number): Parsed`: tries, for each `"memories"` text in order, the object around it (from the nearest `{` before it to its matching `}`, braces inside strings skipped) and takes the first whose `memories` is an array, falling back to first `{` to last `}`; trailing commas before `}` / `]` outside strings removed; `JSON.parse`; `ok: false` when neither candidate parses to an object with a `memories` array. Items checked with zod (kind one of four; title 1..200 and content 1..1,000 after trim, newlines in both collapsed to one space; `valid_from` a real `YYYY-MM-DD`). Invalid items counted in `invalid`; valid ones past `max` dropped uncounted; each memory built field by field.

Also from `src/memory/reflect.ts` (used by the worker and `commons reflect`, stage 4):
- `type ReflectionRun`: the `reflection_runs` row (`id` `ref_` + 16 hex, `conversation_id`, `at`, `from_turn`, `to_turn`, `turns`, `memories_returned`, `saved`, `unchanged`, `failed`, `parse_ok`, `attempts`, `failure: "parse" | "save" | "call" | null`, `model`, `usage_input`, `usage_output`, `ms`); `parse_ok` is a boolean here and 0/1 in the table.
- `type ReflectDeps = { db, ask(conversationId, system, user): Promise<Completion>, saveDeps(conversationId): SaveDeps, model, maxMemories, today(), now(), mask(text), failuresDir, log(line: TypedError | ReflectionRun | SaveDecision) }`, exactly as the plan.
- `PARK_AFTER = 3`.
- `reflectConversation(deps, conversationId): Promise<ReflectionRun | null>`: `null` (no call, no row) when the conversation does not exist or has no turn after `reflected_through`. Otherwise the plan's steps 1–6: a throw from `ask` is `failure: "call"`, logged as `reflection.call_failed` (owner and retry from the thrown fields, `commons` / `unknown` when absent); a parse failure logs `reflection.parse_failed` with `length` and retries once with `user + "\n\n" + JSON_ONLY_NUDGE`; a second one writes `mask(reply)` to `<failuresDir>/<conversationId>-<from_turn>.txt` and is `failure: "parse"`. Each memory goes to `saveMemory` as `{ kind, title, content, project: conv.project ?? UNASSIGNED, source_conversation_id, confidence: 55, idempotency_key: idempotencyKey(m), valid_from? }`, `recorded_by` left out (null). `unchanged` outcomes count in `unchanged`, every other outcome in `saved`; a throw is logged as `reflection.save_failed` (`retry: "backoff"` when retryable, else `"never"`) and counted in `failed`, and a retryable one makes `failure: "save"`. The run row commits in one transaction with either the watermark (`null` / `parse` → `reflected_through = to_turn`, `last_failure` = the failure) or the park check (`save` / `call` → watermark kept; `last_failure = 'save'` when the unbroken streak of `save` runs ending with this one on this `from_turn` (with `call` runs left out: they neither count nor break it) is a multiple of `PARK_AFTER`, so after an un-park the count starts over: stage 4; a `call` failure never parks, spec §10.5 step 5, and the picker backs it off instead: closing fixes); then the run is logged and returned.

From `src/memory/prompts.ts`:
- `reflectionPrompt(transcript: string, today: string, max: number): { system: string; user: string }`. `user` is exactly `Today is <today>.\n<transcript>\n<escaped transcript>\n</transcript>`.
- `JSON_ONLY_NUDGE: string`: the retry sentence; the caller appends it as `user + "\n\n" + JSON_ONLY_NUDGE` (no leading newline in the constant).

M6 stage 1b (Tasks 4, 6):

- `buildTranscript(db, conversationId, afterTurn, toTurn?)` — through `toTurn` when given (dry runs over a fixed range); unchanged without it.
- `promptHash(system): string` — sha256 hex of the reflection system prompt.
- `ReflectDeps.ask(conversationId, system, user, runId)` and `saveDeps(conversationId, runId)`: `cli.ts` binds the run id into the own-call deps (`request_meta.reflection_run_id` on the reflection, judge and embedding rows) and the save deps (`source: "reflection"`, `reflectionRunId`, `onDecision` writing `save_decisions`).
M7 Stage 2 (Task 3; spec §5):

- `type Transcript` gains `withheld: { count: number; names: string[] }`: the number of `tool_calls` rows whose result was withheld, and their distinct names in first-seen order (`{ count: 0, names: [] }` when none).
- `buildTranscript(db, conversationId, afterTurn, toTurn?, withheldTools: string[] = [])`: a row whose `name` is in `withheldTools` (exact, case-sensitive `includes`) renders as `TOOL <name>: [result withheld: web content]` (`WITHHELD_LINE`) and counts in `withheld`; the row itself is untouched (the dashboard and `rebuild` still show `result_text`). Without the list nothing changes.
- `ReflectDeps` gains `withheldTools: string[]` (`memory.withheld_tools`; required) and `event?: (e: EventInput) => void` (`eventSink().event`). `reflectConversation` passes the list to `buildTranscript` and, after the run-row transaction commits, when `withheld.count > 0`, emits one `{ kind: "reflection", code: "reflection.results_withheld", refId: run.id, conversationId, json: { count, names } }`; nothing when the list is empty or no listed tool ran. `cli.ts` `workerDeps` passes `config.memory.withheld_tools` and `sink.event`; `eval.ts` `dryRun` passes `deps.withheldTools` to `buildTranscript`, so a dry run sees the same transcript a run does.

- `Parsed` ok gains `invalidItems: { item, reason }[]` (non-enumerable; `invalid` is its length; the reason is zod's issues, `path: message`, joined by `; `). Each invalid item is a decision `invalid` with `reflection.invalid_item` and the run id, written before the saves.
- Each run writes `reflection_run_meta(reflection_run_id, prompt_hash, raw_reply_path)` in the run row's transaction.
- See `evidence.md` §3 for the two pinned names kept at M3's (`ref_` ids, the first raw reply file's name).

M10 Stage 1b (Tasks 1 and 2; commits 6aebaf8, 993cd3f): chunked reflection.

- `buildTranscript(db, conversationId, afterTurn, toTurn?, withheldTools = [])` keeps its name and parameters and returns `Transcript[]`: chunks in turn order, `[]` when there is no turn (callers that tested for `null` test for an empty array). A chunk is whole turns (a turn = its USER line plus that turn's ASSISTANT and TOOL lines, built and cut per line exactly as before). Turns are added to the current chunk while its text stays within `CHUNK_CHARS = 12_000` (the old head + tail, so one chunk costs what one pass cost before); a turn that would push it over starts the next chunk. A single turn longer than `CHUNK_CHARS` is its own chunk, cut to head 4,000 + `"\n…\n"` + tail 8,000: the only place the cut survives (a cut turn is still over `CHUNK_CHARS`, so it never shares a chunk). At most `MAX_CHUNKS = 4` chunks per call; the turns after them are not returned (the loop stops reading there). Each chunk carries its own `fromTurn`, `toTurn`, `turns` and `withheld`. Both constants are unexported; `src/dashboard/actions.ts` mirrors them as `TRANSCRIPT_CHARS` and `MAX_CHUNKS` for the estimate. A conversation that fits is one chunk whose text is byte-identical to the pre-chunking transcript (pinned by the two-turn fixture's exact text).
- `reflectConversation` loops over the chunks: one ask per chunk with the nudge retry, parse, save through `saveMemory` with the same idempotency key (a memory returned by two chunks is saved once, the second is `unchanged`); `saveDeps(conversationId, runId)` is bound once per pass, at the first chunk that parsed. One `reflection_runs` row per pass: `from_turn` the first chunk's `fromTurn`, `to_turn` the last chunk that was asked (the failing one included on a call failure), `turns`, `memories_returned`, `saved`, `unchanged`, `failed`, usage summed over the chunks asked, `attempts` the total calls, `ms` the whole pass. `parse_ok` is true when at least one chunk parsed and none failed to parse. Failures: a parse failure on a chunk (after its nudge) loses that chunk's memories, sets `failure: "parse"` (unless a save failure already set `"save"`), writes that chunk's masked raw reply as `<conversationId>-<from_turn>.txt` for the first chunk and `<conversationId>-<from_turn>-c<n>.txt` for chunk `n` after it (a repeat adds the run id as before), and the loop continues; a call failure on a chunk stops the loop with `failure: "call"`: the chunks before it are saved and idempotent, so `reflected_through` advances to the last chunk that was asked and handled before it whose saves all went through (nothing advances when the failing chunk is the first, as before); a save failure keeps the old rule and the park count. The `reflection.results_withheld` event sums `withheld` over the chunks asked.
- When `buildTranscript` returned fewer turns than exist (the cap), `reflected_through = ` the last returned chunk's `toTurn`, so `pickConversation` picks the conversation again on the next poll (it still has turns after `reflected_through`) and the SessionEnd hook's pass is followed by the poll's: twelve chunks' worth of turns reflect in three consecutive passes with three contiguous run rows, every memory saved once (tests in `test/reflect.test.ts` and `test/worker.test.ts`).
- `dryRun` (`eval.ts`) loops over the same chunk list (`eval.md` §2) and the dashboard estimate prices one reflection call per chunk a pass may ask (`eval.md` §5).

## 3. Decisions not in the plan, and why

- **`valid_from: null` is read as absent**, not as an invalid item. Models often write `null` for an optional field; dropping the whole memory for it would lose a durable fact. Any other non-date value still makes the item invalid.
- **An unreadable `response_json`** (not JSON) gives no ASSISTANT line instead of throwing, the same as a null one: the transcript is best-effort over stored rows.
- **A `tool_calls` row with no joined result** writes `TOOL <name>: ` with an empty text, so the model still sees that a tool ran.
- **`memories_returned` counts valid plus invalid items** (what the model returned as items); valid items past `maxMemories` are dropped by the parser and not counted. `failed` starts at `invalid`.
- **The `reflection.save_failed` log** carries `owner: "commons"` and the retryable decision as its `retry` (`backoff` / `never`).
- **Usage on attempt 2** is the sum of both calls' fields, NULL when either is NULL; a call that throws adds nothing (a first-call throw leaves both NULL).
- **The transaction is `begin` / `commit` on `deps.db` directly**, not `MemoryStore.tx`: `ReflectDeps` has no store outside `saveDeps`, and the body is synchronous.
- **The date sentence says today's date is stated first in the user message** (spec: "which the instruction supplies"); the plan pins `Today is <today>.` in the user message, so the system text points there instead of repeating it.

M10 Stage 1b:

- **The dashboard estimate counts turns, not chunks.** The brief says the estimate uses the same chunk list; the estimate route may not read `response_json` (§11.2, pinned by the SQL-capture test in `test/dashboard-actions.test.ts`) and chunking needs the bodies. A chunk holds at least one turn, so the estimate prices `min(MAX_CHUNKS, max(1, unreflected turns))` reflection calls, each at a full chunk: an upper bound, as the estimate already was.
- **A save failure outranks a later parse failure in `run.failure`.** With `"parse"` the watermark moves past every chunk; with a lost retryable save in an earlier chunk that would skip the memory for good, so `"save"` stays and the park rule applies. The watermark on a call failure likewise stops before a chunk whose save failed.
- **`raw_reply_path` records the first failed chunk's file** when several chunks of one pass fail to parse (one column); the other files are on disk under their `-c<n>` names.
- **`parse_ok` = at least one chunk parsed and none failed**, which is the old meaning for one chunk; a run whose only asked chunk failed with `call` is `parse_ok: false`, as before.
- **A dry run over a range longer than four chunks stops short**: its `to_turn` is the last chunk's `toTurn`, not the requested end.

## 4. How to test

```bash
npx vitest run test/reflect.test.ts
```

Passes with `Tests  44 passed (44)` after M10 Stage 1b (28 at M3; Stage 1b added four `buildTranscript` chunk tests, replaced the whole-transcript cut test, and added four pass tests: three passes over twelve chunks, a memory in two chunks, a call failure on chunk 3 of 4, a parse failure on chunk 2 of 3). The chunk tests build turns of about 5,900 characters (`mediumTurn`: two fit a chunk, three do not) through the recording path. At M3 the file printed `Tests  28 passed (28)` (the two reflection probes of `fixtures/memory-probes.json` run here; `test/memory-save.test.ts` runs the other 18 and checks the file holds 20). The full gate, `npm test`, prints `Test Files  19 passed (19)` and `Tests  294 passed (294)`; `npm run typecheck` and `npm run check` print nothing after their headers; `node -e "import('./src/memory/reflect.ts')"` prints nothing. The transcript tests seed `openDb(":memory:")` through `RecordStore.write` + `TurnTracker.apply` with masking on, as the request path does. The pass tests use a scripted `ask`, the real `saveMemory` on a `MemoryStore` over the same database with a silent judge and `embedOf: null`, and a store whose `insert` throws for one title to stand in for locked and refused saves.

## 5. Known limits

- **Finding the JSON:** the object around each `"memories"` text is tried in order, so prose mentioning `"memories"` or an earlier `{"memories":"none"}` does not hide the real object. The candidate is the nearest `{` before the key, so a `memories` key nested in another object (`{"result":{"memories":[…]}}`) is found through its inner object. When no candidate holds an array, the fallback (first `{` to last `}`) fails if the prose has other braces too; the retry nudge is the remedy.
- **A web tool under a name not in `memory.withheld_tools` is not withheld** (M7 Task 3): matching is exact and case-sensitive, so `Search_Web` or an MCP tool (`mcp__<server>__<tool>`) keeps its result until its exact name is added; nothing in the transcript marks it as web text. Tool results were already cut to 300 characters by `turns.ts`, so what the guard closes is the first 300 characters of a listed tool's result, never a whole page. The event fires also when the run itself failed (`call`, `parse`), since the transcript was built either way.
- **The head/tail cut is by character**, so it can split a line or a surrogate pair; the `…` marker shows where.
- **OpenAI replies whose `message.content` is an array of parts** give no ASSISTANT line (only a string content is read). Stored M1 bodies are assembled non-stream shapes, where it is a string.
- **Only assistant text reaches the transcript**: tool-call arguments (`tool_calls.arguments_json`) are not included, only the tool's name and result.
- **Parking needs the same `from_turn`.** Consecutive `save` runs are counted per `(conversation_id, from_turn)` in insertion order (`call` runs skipped); a `parse` run or a success moves the watermark, so `from_turn` changes and the count starts over. A parked conversation keeps its watermark; un-parking is stage 4's (`commons reflect --now`).
- **The idempotency key protects a retry only when the model repeats a memory word for word.** A retried pass whose reply rewords a memory gets a new key, so the save reconciles it against the copy saved the first time: usually a `same` merge (confidence +5), not a second row.
- **A crash between the saves and the run row** leaves the saved memories and no run row; the rerun finds them through their idempotency keys, so nothing is saved twice, but they count as `unchanged` then.
- **A repeated parse failure on the same `from_turn`** (only after a manual watermark reset) is kept as `<conversationId>-<from_turn>-<runId>.txt`; the first keeps the M3 name. Raw reply files are never pruned.
- **Turns are the M1 turn rows**: a failed first request opens no turn (record-and-turns §5), so its prompt never reaches reflection until the client's retry opens the turn.
- **A memory that spans two chunks** (stated in one, corrected in the next) reaches the judge as two saves in order: the normal conflict path (`same` / `conflict` / `distinct`), not one memory. M10 Stage 1b.
- **A pass costs up to four reflection calls** (eight with every nudge), one per chunk; a 100k-character session is three passes, a minute apart under the worker's poll.
- **A turn over 12,000 characters still loses its middle**: it is cut to head 4,000 + tail 8,000 as the whole transcript was before.
- **Chunk boundaries are by character count, not by topic**: a fact and its correction can fall in different chunks (see the first limit); a chunk never splits a turn, so the question and its answer stay together.

## 6. What the next stage needs to know

- Stage 4 builds `ReflectDeps`: `ask` = `complete` with `OwnCallDeps` bound to that conversation and `{ model: memory.reflection_model, system, user, maxTokens: 2048, purpose: "reflection", timeoutMs: 60_000 }`; `saveDeps(id)` with `makeJudge` and `embedOf` bound to `id` and the server's `MemoryStore`; `failuresDir` = `<data_dir>/reflection-failures`; `log` routes the `SaveDecision` lines too.
- `reflectConversation` never touches `reflecting_since`: the caller claims before and releases after, also when it throws (the run-row transaction can fail on a locked database; it then rolls back and rethrows, with nothing written).
- The picker skips `last_failure = 'save'` (parked) and, for one quiet period, a conversation whose latest run failed with `call`; `last_failure = 'parse'` is informational, the watermark already moved past those turns.
- `null` means there was nothing to reflect and no row was written.
- M10 Stage 1b: a run row's `to_turn` is the last chunk asked, not the end of the conversation; `reflected_through` after a pass may be below the last turn when the conversation had more than four chunks (the next pass continues). Stage 3 (confidence, recency) reads `reflection_runs` unchanged.
