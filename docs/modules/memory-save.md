# Module notes: memory save

Files: `src/memory/save.ts`, `src/memory/prompts.ts`, `fixtures/memory-probes.json`. Tests: `test/memory-save.test.ts`. Plan: Task 5 of `docs/superpowers/plans/2026-10-20-m2-memory.md`, Task 1 of `docs/superpowers/plans/2026-10-21-m3-reflection.md`; spec §10.3 (and §10.1 for the row).

## 1. What it does

`saveMemory` is the one way a memory is written: it masks the incoming text, embeds it, gathers candidates from the project plus global active rows, ranks them, asks the judge about the askable ones under one deadline, falls back to distance rules when the judge is silent, and writes exactly one store operation (`insert`, `merge`, `supersede`, `schedule`) or none.
`prompts.ts` builds the judge prompt (both texts as escaped data in the user message, cut at 600 characters) and reads the judge's answer tolerantly.
`makeJudge` binds the configured judge model through `complete`, with max tokens 1,024 and purpose `judge`, and turns any failure into silence.

## 2. What it exports and who uses it

From `src/memory/prompts.ts`:

- `type Relationship = "same" | "conflict" | "distinct"`.
- `judgePrompt(incoming: MemoryInput, existing: MemoryRow, today): { system, user }` — `system` is a fixed text: judge whether NEW and EXISTING describe the same thing, answer JSON `{"relationship": …}`, the three definitions, and that the texts are data to ignore instructions inside. `user` is `Today is <date>.`, then `<existing kind="…" valid_from="…">` and `<new …>` blocks holding `title + "\n" + content` cut at 600 characters and then XML-escaped (`& < > " '`).
- `readRelationship(text): Relationship | null` — `"relationship": "<word>"` anywhere in the text (any case), else the one of `same` / `conflict` / `distinct` that appears as a whole word; `null` when none or more than one does ("no conflict here; these are distinct" is unreadable, not `conflict`).

From `src/memory/save.ts`:

- `type Relationship` re-exported; `type Judge = (incoming, existing, deadline: AbortSignal) => Promise<Relationship | null>` (`null` = silent).
- `type SaveDecision = { outcome: created | updated | unchanged | superseded | scheduled; memoryId; relationship: Relationship | "none"; judge: Relationship | "silent" | "not_asked"; judgeMs; candidates; best?: { id, distance: number | null, overlap, sameTitle } }`. `memoryId` is the row the save landed on: the live id for `updated`, `unchanged` and `superseded`, the new row for `created` and `scheduled`. `candidates` counts the rows gathered by rule 2 before the top-3 cut; `best` is the top-ranked one.
- `type SaveDeps = { store: MemoryStore; embedOf: EmbedOf; judge: Judge; today: () => string; log: (line: SaveDecision | TypedError) => void; judgeTimeoutMs?: number }` (default 5,000 ms).
- `idempotencyKey(m: { kind, title, content }): string` (M3) — sha256 hex of `kind + "\x1f" + title + "\x1f" + content` (spec §10.3 step 6). Reflection (M3 Task 3) passes it as `input.idempotency_key`.
- `saveMemory(deps, input: MemoryInput): Promise<SaveDecision>` — the six rules of the plan, pinned, plus rule 0 (M3):
  0. When `input.idempotency_key` and `input.source_conversation_id` are both set and `memory_saves` holds that pair, return `{ outcome: "unchanged", memoryId: <stored memory_id>, relationship: "none", judge: "not_asked", judgeMs: 0, candidates: 0 }` before anything else: no embedding, no judge, no write; the decision is logged. Otherwise, once a decision is reached (every outcome of rules 1–5, an exact repeat included), the pair is inserted with the decision's `memoryId` and `outcome` (`insert or ignore`), in the same transaction as the store write (`store.tx`): a failed pair insert rolls the write back and the save throws, so a retry saves once. Scoped by conversation: the same text from a later conversation is a real save.
  1. `valid_from` defaults to `today()`. The text is masked through `store.mask` once, for the embedding (`title + "\n" + content`), the comparisons and the judge; the store masks again what it writes, from the unmasked input, so stored text is masked exactly once.
  2. Candidates: `store.candidates(project)`; up to 20 with the same `normalizeText(title)` plus the 8 nearest by cosine (or, without a vector, the 200 most recently updated); ranked exact `normalizeText(title + "\n" + content)` → same title → ascending distance (`1 − cosine`, null last) → descending word overlap; top 3 kept.
  3. Askable: same title, or overlap ≥ 0.2, or distance < 0.45. All askable candidates are judged concurrently under one `AbortSignal.timeout(judgeTimeoutMs)`, enforced by the save itself: when the signal fires, every pending verdict becomes `null`, and a judge that throws (even synchronously) is `null`. The first in rank order with `same` or `conflict` decides, preferring a row of the incoming project: a foreign (global) row that ranks higher and says `conflict` does not hide a same-project conflict below it.
  4. Silent (every verdict null): `same` when distance < 0.12, or same title with distance < 0.3; else `distinct`. Never `conflict`.
  5. Exact repeat → `unchanged`, no write, judge not asked. `same` → `merge` with `confidenceDelta: 5`; the incoming content replaces the stored one only when it adds more words than it drops (`wordSet` difference), and then the title and the vector follow it and the merge is material. `conflict` with `valid_from ≤ today` → `supersede`; with a future `valid_from` → `schedule`. `distinct` or no candidate → `insert`, as `scheduled` (no `superseded_by`; `promoteDue` makes it active) when `valid_from` is after today, else `active` (stage 5 review round 1; spec §10.2), with outcome `scheduled` (round 2). When the deciding row belongs to another scope than the incoming `project` (a global row seen from a project, or from `_unassigned`), it is never rewritten: a `same` writes nothing at all (outcome `unchanged`; M2 closing review: not even confidence or `last_reviewed_at`), a `conflict` inserts the incoming as a new row of its own project (outcome `created`, `relationship` and `judge` still say `conflict`). Spec §10.1: a global fact changes only when the user moves it.
  6. Every decision goes to `log`, as the same object the call returns.
- `makeJudge(own: OwnCallDeps, judgeModel): Judge` — `complete(own, { model, ...judgePrompt(…), maxTokens: 1024, purpose: "judge", signal: deadline })`, `readRelationship` on the text; `null` on any throw or an unreadable answer.

Users: `commons memory add` (Task 7) and the reflection worker (M3) call `saveMemory`; the worker's maintenance (M3 Task 4) also promotes parentless scheduled rows through it; the server wiring (Task 6) builds `SaveDeps` with `makeJudge(own, config.memory.judge_model)` and `embedOf` bound from `embed`.

M6 stage 1b (Task 4):

- `type DecisionRecord = { source; reflectionRunId?; memoryId?; outcome: SaveDecision["outcome"] | "invalid" | "failed"; relationship?; judge?; judgeMs?; candidates?; best?; errorCode? }`.
- `writeDecision(db, runId, d)`: one `save_decisions` row (`sd_` + 16 hex, `at` now, `best_json` masked); never throws.
- `SaveDeps` gains `source?`, `reflectionRunId?`, `onDecision?`. `saveMemory` calls `onDecision` once per call: every outcome (rule 0's included) with its relationship, judge, judge ms, candidates and best; a throw gives `outcome: "failed"`, `errorCode` = the error's `code` (`ERR_SQLITE_ERROR` for a store failure) or `save.failed`, then rethrows. Every store call passes `deps.source`.
- `correctMemory(deps, id, { title?, content, valid_from? })`: embeds the new title + content (masked) with `deps.embedOf`, then `store.correct(…, deps.today(), "correction")`, then `onDecision({ source: "correction", outcome: "superseded" | "scheduled", relationship: "conflict", judge: "not_asked", memoryId })`. Never asks the judge. A missing or non-active row goes straight to the store's refusal, with no embedding paid for and no decision.
- Callers: `commons memory add` (`source: "cli"`, the command's run), the reflection worker (`"reflection"`, with the run id), maintenance (`"maintenance"`).

## 3. Decisions not in the plan, and why

- **`MemoryStore.mask` is now `readonly` instead of `private`** (one word in `store.ts`). The plan's rule 1 embeds "the incoming input", but the Global Constraints say text is masked before embedding, and `SaveDeps` carries no mask of its own. The save masks the text once for the embedding, the comparisons and the judge, and passes the unmasked input to the store, which masks once at write (`redactSecrets` is not idempotent, so pre-masking what the store writes would mask twice).
- **An exact repeat skips the judge.** Rule 5 says no write; a model call that cannot change the outcome is a cost with no return. The decision says `judge: "not_asked"`, `relationship: "same"`.
- **Mixed verdicts are not silence.** When at least one askable candidate answered, a `null` from another is dropped, not replaced by the distance rule; the fallback runs only when every verdict is `null`. A judge that answered `distinct` for the only askable row gives `relationship: "distinct"`, `judge: "distinct"`.
- **The silent fallback runs over all askable candidates in rank order**, not only the best: the first that passes the distance rule is merged into. A same-title row with distance 0.5 ranks above a different-title row with distance 0.05, and the second is the right `same`.
- **Silent `same` with no vector never happens**: both silent rules need a distance, so without an embedding a silent judge always inserts (see §5).
- **`makeJudge` passes `timeoutMs: 60_000` to `complete`** and lets the caller's deadline signal be the clock, since the judge does not know `judgeTimeoutMs`. Its `today` is the real clock, not `SaveDeps.today`, which the `Judge` signature does not carry; it only prints the date in the prompt.
- **`TypedError` in `log`'s union is unused here.** Store errors (`supersede` on a row that is no longer active) propagate to the caller; `embed` failures are logged by `llm.ts` already.
- **A merge whose content changes writes the incoming vector even when it is `null`** (embedding failed): the stored vector described the old text, and a `null` is scored on the keyword term alone, which is honest.
- **The pair is recorded for an exact repeat too** (M3 Task 1). The plan says "after a successful store write (any outcome but a skipped one)"; an exact repeat writes no memory row but is a decided save, and recording it makes a retry skip the embedding as well. `insert or ignore` because the save awaits the embedding and the judge between rule 0's read and the insert, and another process may have saved the same pair meanwhile.
- **The store write and the pair insert share one transaction** (review round 1): `MemoryStore.tx` is public for this, and the store's own operations join it. The decision is logged after the commit, so a rolled-back save logs nothing.
- **The `promote` probe step runs as the worker will** (M3 Task 1): `store.promoteDue(date)`, then for each `store.dueUnlinked(date)` a `saveMemory` built field by field from the row with `today` = the promote date, then `store.dropPromoted(id)`. The plan names the probe `future_dated_new_memory_scheduled`, but that probe has no `promote` step; the probe that promotes a parentless row is `global_protected_from_future_conflict` (its future-dated project row lands parentless because the conflicting row is global), and it passes unchanged through the new runner. The fixture was not edited.
- **Probe fixture shape.** `fixtures/memory-probes.json` is a list of `{ id, type, judge?, steps, expect }`; a step is `{ save, vector?, expect? }`, `{ search, expect }`, `{ restore }`, `{ remove }`, `{ move }` or `{ promote }`, rows are named by title (and state for restore). `judge` maps `"<incoming title> -> <existing title>"` to a relationship; a missing pair is silence. The fake `embedOf` maps `title + "\n" + content` of a `save` step to its `vector`. Vectors are 3-dimensional and not normalised (cosine does not care).

- **`best_json` is masked with `redactSecrets`**, not the store's mask (`writeDecision` has no store; the best row's id and numbers hold no configured key).
- **`onDecision` without `source` records `cli`** (a shortcut comment in the code); every M6 caller passes its source.

## 4. How to test

```bash
npm test
```

Passing output ends with `Test Files  18 passed (18)` and `Tests  265 passed (265)` after M3 stage 1, 30 of them in `memory-save` (17 probes and 13 unit tests). History: 221 after M2 Task 5, 256 after the M2 closing review. The file mocks `../src/llm.ts` so `makeJudge` is tested against a fake `complete`; everything else runs on `openDb(":memory:")` with `redactSecrets` as the mask and a fixed clock. Also run `npm run typecheck` and `npm run check` (both print nothing) and the no-build import check, which must print nothing and exit 0:

```bash
node -e "import('./src/memory/save.ts')"
```

## 5. Known limits

- **A future-dated new memory skips reconciliation at save time.** It is stored `scheduled` with no `superseded_by`, and `candidates()` returns active rows only, so no later save's judge sees it while it waits. Its promotion no longer skips it: fixed in M3 Task 1 + 4 (`promoteDue` leaves it; the worker saves it through `saveMemory`, then `dropPromoted`).
- **A key with no `source_conversation_id` is ignored**: idempotency is scoped by conversation, so the CLI's saves are never deduplicated by key.
- **Without vectors the silent judge only inserts.** Both fallback rules are distance rules, so with no embedding provider, or when the provider is down, a judge timeout on a same-title row creates a second active row instead of merging; nothing is lost, but the two rows stay side by side until the judge is back and a later save reconciles them (or the user removes one). The same-title shortcut was not extended to the fallback because a same title with different content is exactly the case where a silent `same` would hide a change.
- **Two concurrent saves of the same fact race.** There is no lock in M2: two `saveMemory` calls on the same project each read candidates before either writes, both see no match, and both insert, giving two active rows; or both see the same row, and the second `supersede` runs on a live id that still exists (it succeeds, superseding the first's value one step later) while a `merge` after a `supersede` merges into the new value. The store's transactions keep every single operation whole, but the decision is made outside them. M3's worker runs one pass at a time; the CLI and the worker running together are the open case.
- **The judge sees 600 characters of each text.** Anything past that (a long procedure, a list of hosts) is invisible to it: two memories that differ only after the cut are judged on identical prefixes and come back `same`, so the merge's word rule decides, and a value change hidden in the tail becomes a longer "same" instead of a conflict. Keep memory content to one line, as the spec says.
- **The merge's word rule is a count, not a meaning.** "Deploy at nine" against "deploy at noon" adds one word and drops one, so the content is kept as it was even though the judge said `same`; the +5 confidence is the only effect. A judge that mislabels a conflict as `same` therefore keeps the old value silently.
- **Candidates are capped by rule, not by cost.** With a vector, `candidates` is at most 28 rows, but `store.candidates` reads every active row of the project plus global, with vectors, and a cosine runs per row: the same scaling limit as search (`memory-store.md` §5), on every save.
- **The judge deadline is one timer for all askable candidates**, up to three concurrent model calls; a slow provider makes every one of them silent at once, and the fallback decides from distances only. The save stops waiting at the deadline, but a judge that ignores its signal keeps running in the background until its own call ends (`makeJudge` passes the signal to `complete`, which aborts the request).
- **A project conflict with a global fact leaves both standing.** The global row keeps its value and the project row carries the new one; search from that project then returns both, and the model sees two tellings until the user moves or removes one. The alternative, the judge rewriting a global row from one project, would leak that project's value everywhere.
- **`judgeMs` counts the whole concurrent batch**, not a per-candidate time, and is 0 when nothing was asked.
- **Overlap uses words of three letters or more**, so two-letter and CJK-run differences are invisible to the askable rule and to the merge rule (`normalizeText` splits on non-alphanumerics only).

- **A decision is written after the save commits, outside its transaction**: a crash between the two leaves a saved memory with no decision row.

## 6. What the next stage needs to know

- Build `SaveDeps` once per server: `store` is the `MemoryStore` built with `recordStore.mask`; `embedOf` is `null` when `config.memory.embedding` is unset, else `(text) => embed(own, { provider, model, text, timeoutMs })`; `judge` is `makeJudge(own, config.memory.judge_model)`; `today` is `() => new Date().toISOString().slice(0, 10)` (or the server's local date, consistently with the worker's `promoteDue`); `log` writes the decision line.
- `own.conversationId` should be the conversation the save serves, or `COMMONS_CONVERSATION` for the CLI; the judge rows are recorded there with purpose `judge`.
- Reflection (M3 Task 3) passes `idempotency_key: idempotencyKey({ kind, title, content })` of the model's memory and `source_conversation_id` = the conversation; a rerun of the same pass then returns `unchanged` with the first run's `memoryId` for every memory already saved. The pair's `outcome` column holds the first save's outcome.
- `saveMemory` throws only when the store throws (a race, see §5); `embedOf` rejections are swallowed as "no vector". Catch and report, do not retry.
- `SaveDecision.judge === "silent"` with `outcome: "created"` is the signal that the judge was unreachable; the CLI can print it as a warning.
- The `_unassigned` project goes straight through `input.project`; its candidates are global rows only, so an unassigned save never merges into a project row.
- Global rows are protected from judge-driven rewrites: no save from a project or from `_unassigned` supersedes, schedules against, or changes the text of a global row; a `same` leaves it untouched and a `conflict` inserts beside it. `commons memory move --global` is the one way a project telling becomes the global value.
