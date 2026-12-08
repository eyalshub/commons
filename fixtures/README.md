# Fixtures

Every file and folder here, with its test. How the two recorded loops are built is explained below; the rest are small, made-up or hand-written sets (never real sessions, keys or personal data).

| Entry | What | Used by |
|---|---|---|
| `claude-code-loop.jsonl`, `openai-loop.jsonl` | two invented agent loops (9 and 4 lines), described below | `test/replay.test.ts` via `test/helpers/replay.ts` |
| `memory-probes.json` | 20 probes (`save` and `reflection` types): a memory save or a conversation, the expected outcome, a fake embedding vector | `test/memory-save.test.ts`, `test/reflect.test.ts` |
| `retrieval-set.json` | `memories` (with 8-dimension vectors) and `cases` (a question and the memories it must find) | `commons eval-retrieval`, `test/retrieval-eval.test.ts` |
| `route-cases.json` | 30 first messages with the tier the free rules must pick (empty, short, Hebrew, with a document) | `test/route-rules.test.ts` |
| `route-signals.json` | `positive` (20) and `negative` (20) phrases for the "you were wrong" correction signal | `test/route-rules.test.ts` |
| `guardrails/detect.jsonl` | 27 made-up labelled answers and errors (`name`, `input`, expected `outcome` and `layer`) | `test/guardrails-detect.test.ts` |
| `cookbook/` | the chef importer's input in miniature: `RAW_recipes.csv` (12 invented Food.com-shaped recipes), `RAW_interactions.csv` (18 reviews), `pages.json` (2 Wikibooks-shaped pages) | `test/cookbook-import.test.ts`, `test/cookbook.test.ts`, `test/tools.test.ts` |

Smaller test-only data lives in `test/fixtures/` (see `test/AGENTS.md`).

## The two agent loops

Both loop files are **invented for this repository**. No line was recorded from a real session; the model names, session ids, tool ids, file names and shell output are made up, and nothing here comes from any other project.

Each file is one conversation in the trajectory line shape of the design spec (§12), one JSON object per line, plus one annotation field. `test/helpers/replay.ts` exports the type (`FixtureLine`); `test/replay.test.ts` runs them through the real server against the mock upstream.

| file | lines | what it shows |
|---|---|---|
| `claude-code-loop.jsonl` | 9 | A Claude Code session: a Haiku title call without tools (seq 1), turn A (seq 2–6: user text → `Bash` → `Edit` → two 529 retries → `end_turn`), turn B three minutes later (seq 7–9: user text → `Bash` → one 529 retry → `end_turn`). Three tool calls, each joined to its result. Cache reads are about 96 % of input after the first call of each turn. |
| `openai-loop.jsonl` | 4 | An OpenAI-chat session (Codex): a title side call, then one turn with one `shell` tool call and a 429 retry. `usage.cache_read` carries `prompt_tokens_details.cached_tokens`. |

The 529 and 429 rows are there on purpose: the provider overload path (Review Focus 2) is part of what a recorded loop looks like, and a retry is an identical request body, which the cache simulation must treat as fully warm.

## The `new` field

`request.new` is the **delta**: what this request added since the previous request of the conversation, as the `Delta` type in `src/turns.ts`:

- `{ "kind": "user_text", "text": "…" }`: the person typed something; starts a turn.
- `{ "kind": "tool_results", "results": [{ "id", "content", "approxTokens" }] }`: the client returned tool results for the tool calls of the previous response; `id` matches a `tool_use` id (Anthropic) or `tool_call_id` (OpenAI) in the previous line's `response.content`.
- `{ "kind": "side_call" }`: a request without tools (title generation); it opens and closes no turn and carries no text, so the replay harness gives it a fixed one-line prompt.

Two differences from a line the server records, kept as they are (no loader unwraps them): a fixture's `new` is a **single object**, while a recorded line's `new` is a **one-element array** holding that object (the store wraps the delta); and a fixture may **omit** `client.version` and `client.sessionId`, while a recorded line writes `null` for them.

The full request body is **not** stored. `rebuildRequests` in `test/helpers/replay.ts` reconstructs it: a synthetic system prompt of `systemTokens × 4` characters, `toolCount` synthetic tools (named `Bash`, `Edit`, … or `shell`, …), and the message history accumulated from every earlier line's `new` and `response.content` (a failed line adds nothing to the history, so its retry rebuilds the same body). `messageCount` must equal the length of that rebuilt history; the replay test checks it.

## Other fields

- `turn`: the annotation the replay test asserts against. `start` and `end` mark the first and last `seq` of a completed turn; `continue` is inside a turn (including failed requests); `side` is a side call.
- `response.usage`: what the original run reported. During replay the mock upstream **recomputes** usage with `simulateCache` (tokens ≈ characters ÷ 4 per block), so the recorded rows differ from these numbers; only `output` is taken from the fixture.
- `at`, `firstByteMs`, `durationMs`: documentary only; the mock does not delay.
- `client.sessionId`: for Anthropic lines it travels in `metadata.user_id` (`…__session_<uuid>`), as Claude Code sends it; for OpenAI lines the test sends it as the `session-id` header.
- Secrets: none. Anything that looks like a credential in this directory is a placeholder under 18 characters.
