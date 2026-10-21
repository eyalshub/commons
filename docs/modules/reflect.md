# Module notes: reflect

Files: `src/memory/reflect.ts`, `src/memory/prompts.ts` (reflection prompt). Tests: `test/reflect.test.ts`. Plan: Task 2 of `docs/superpowers/plans/2026-10-21-m3-reflection.md` (Task 3 extends this module with one reflection pass); spec §10.5 steps 2–4, §4.

## 1. What it does

`buildTranscript` turns a conversation's unreflected turns into `USER:` / `ASSISTANT:` / `TOOL <name>:` lines, read only from columns that are already masked, then cut.
`reflectionPrompt` puts the §10.5 rules in the system text and the transcript, XML-escaped, inside `<transcript>` in the user message.
`parseReflection` reads the model's reply tolerantly and checks each memory, so a reply that cannot be read is `ok: false`, never an empty success.

## 2. What it exports, and who uses it

From `src/memory/reflect.ts` (all used by the reflection pass, Task 3):
- `type Transcript = { text: string; fromTurn: number; toTurn: number; turns: number }`.
- `buildTranscript(db: DatabaseSync, conversationId: string, afterTurn: number): Transcript | null`: turns with `idx > afterTurn` by `idx`; per turn `USER: ` + `turns.prompt_text`, then per `origin = 'client'` request of the turn (by `seq`) `ASSISTANT: ` + its reply text (skipped when empty or `response_json` is null) and `TOOL <name>: ` + `result_text` for each of its `tool_calls` rows (insertion order). USER and ASSISTANT texts cut to 2,000 characters; a whole over 12,000 becomes head 4,000 + `"\n…\n"` + tail 8,000. `null` when no turn is after the watermark.
- `type ReflectedMemory = { kind: MemoryKind; title: string; content: string; valid_from?: string }`.
- `type Parsed = { ok: true; memories: ReflectedMemory[]; invalid: number } | { ok: false }`.
- `parseReflection(text: string, max: number): Parsed`: tries, for each `"memories"` text in order, the object around it (from the nearest `{` before it to its matching `}`, braces inside strings skipped) and takes the first whose `memories` is an array, falling back to first `{` to last `}`; trailing commas before `}` / `]` outside strings removed; `JSON.parse`; `ok: false` when neither candidate parses to an object with a `memories` array. Items checked with zod (kind one of four; title 1..200 and content 1..1,000 after trim, newlines in both collapsed to one space; `valid_from` a real `YYYY-MM-DD`). Invalid items counted in `invalid`; valid ones past `max` dropped uncounted; each memory built field by field.

From `src/memory/prompts.ts`:
- `reflectionPrompt(transcript: string, today: string, max: number): { system: string; user: string }`. `user` is exactly `Today is <today>.\n<transcript>\n<escaped transcript>\n</transcript>`.
- `JSON_ONLY_NUDGE: string`: the retry sentence; the caller appends it as `user + "\n\n" + JSON_ONLY_NUDGE` (no leading newline in the constant).

## 3. Decisions not in the plan, and why

- **`valid_from: null` is read as absent**, not as an invalid item. Models often write `null` for an optional field; dropping the whole memory for it would lose a durable fact. Any other non-date value still makes the item invalid.
- **An unreadable `response_json`** (not JSON) gives no ASSISTANT line instead of throwing, the same as a null one: the transcript is best-effort over stored rows.
- **A `tool_calls` row with no joined result** writes `TOOL <name>: ` with an empty text, so the model still sees that a tool ran.
- **The date sentence says today's date is stated first in the user message** (spec: "which the instruction supplies"); the plan pins `Today is <today>.` in the user message, so the system text points there instead of repeating it.

## 4. How to test

```bash
npx vitest run test/reflect.test.ts
```

Passes with `Tests  13 passed (13)`. The full gate, `npm test`, prints `Test Files  19 passed (19)` and `Tests  278 passed (278)`; `npm run typecheck` and `npm run check` print nothing after their headers; `node -e "import('./src/memory/reflect.ts')"` prints nothing. The transcript tests seed `openDb(":memory:")` through `RecordStore.write` + `TurnTracker.apply` with masking on, as the request path does.

## 5. Known limits

- **Finding the JSON:** the object around each `"memories"` text is tried in order, so prose mentioning `"memories"` or an earlier `{"memories":"none"}` does not hide the real object. The candidate is the nearest `{` before the key, so a `memories` key nested in another object (`{"result":{"memories":[…]}}`) is found through its inner object. When no candidate holds an array, the fallback (first `{` to last `}`) fails if the prose has other braces too; the retry nudge is the remedy.
- **The head/tail cut is by character**, so it can split a line or a surrogate pair; the `…` marker shows where.
- **OpenAI replies whose `message.content` is an array of parts** give no ASSISTANT line (only a string content is read). Stored M1 bodies are assembled non-stream shapes, where it is a string.
- **Only assistant text reaches the transcript**: tool-call arguments (`tool_calls.arguments_json`) are not included, only the tool's name and result.
- **Turns are the M1 turn rows**: a failed first request opens no turn (record-and-turns §5), so its prompt never reaches reflection until the client's retry opens the turn.

## 6. What the next stage needs to know

- Call `buildTranscript(db, id, conversation.reflected_through)`; on non-null, pass `transcript.text` to `reflectionPrompt(text, today, maxMemories)` and record `fromTurn`, `toTurn`, `turns` in `reflection_runs`. Advance the watermark to `toTurn`.
- The transcript is already masked (it reads only masked columns); do not mask it again or cut it further. The raw reply kept on disk after a second parse failure is not masked by this module: pass it through `RecordStore.mask`.
- `parseReflection` never throws. `ok: false` is the parse failure; `{ ok: true, memories: [] }` is a real empty answer; `invalid` is worth logging but is not a parse failure.
- Pass each `ReflectedMemory` to `saveMemory` field by field (`kind`, `title`, `content`, `valid_from` when set) plus `project`, `source_conversation_id`, `confidence: 55`, `idempotency_key: idempotencyKey(m)`; never spread it.
