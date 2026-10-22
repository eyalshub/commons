# Module notes: memory store and search

Files: `src/memory/store.ts`, `src/memory/search.ts`. Tests: `test/memory-store.test.ts`, `test/memory-search.test.ts`. Plan: Tasks 3–4 of `docs/superpowers/plans/2026-10-20-m2-memory.md`, Task 1 of `docs/superpowers/plans/2026-10-21-m3-reflection.md`; spec §10.1, §10.2, §10.4, §10.6.

## 1. What it does

`store.ts` is every write and read of the `memories` table: insert, the three-state lifecycle (supersede, schedule, merge, restore, remove, move), the two worker jobs (promote due scheduled rows, expire old superseded rows), FTS5 keyword lookup, and an audit row with the whole row before and after for every change.
Every multi-row operation runs in one transaction; incoming title and content pass through the injected `mask` once, at the write that brings them in (`insert`, `supersede`, `schedule`, `merge`), and stored text is never masked again; vectors are stored as float32 bytes and read back as `Float32Array`.
`search.ts` scores the rows a project can see (its own plus global, active and scheduled) by `0.7 × cosine + 0.3 × keyword`, in JavaScript over the vectors the store returns, and falls back to the top FTS hits read by id, with no vector scan, when there is no query vector.

## 2. What it exports and who uses it

From `src/memory/store.ts`:

- `type MemoryKind`, `type MemoryState`, `type MemoryRow` (the row with `embedding: Float32Array | null`), `type MemoryInput` (`kind`, `title`, `content`, `project`, optional `valid_from`, `recorded_by`, `source_conversation_id`, `confidence`, `idempotency_key` (M3; read only by `saveMemory`, never stored on the row)), `type AuditEntry = { action, reason, before, after, at }`, `const UNASSIGNED = "_unassigned"`.
- `class MemoryStore(db, mask, now?)`. `now` returns an ISO datetime and defaults to the clock; tests inject it. `mask` is a readonly field, so the save (Task 5) can embed, compare and judge the same masked text the store writes. `db` is a readonly field too (M3), so `saveMemory` reads and writes `memory_saves` on the same connection.
  - `tx(fn)` — runs `fn` in one transaction, joining an outer one when already inside. Public since M3 stage 1 review round 1, so `saveMemory` commits its store write and its `memory_saves` pair together.
  - `insert(input, embedding, state = "active", supersededBy = null): MemoryRow` — `valid_from` defaults to today, `confidence` to 55. Audit `insert`.
  - `get(id)`, `list({ project?, unassigned?, state? })` — `project` undefined is every project, `null` global only; `unassigned: true` selects the `_unassigned` rows. Most recently updated first.
  - `candidates(project)` — active rows of the project plus global. `visible(project)` — active and scheduled of the project plus global. For both, `null` and `_unassigned` mean global only, so `_unassigned` rows are never returned.
  - `keyword(query, project, limit): { id, rank }[]` — FTS5 match over visible rows, best `bm25` first.
  - `supersede(activeId, incoming, embedding, reason): { live, superseded }` — the old value is copied into a new `superseded` row (`superseded_by` → the live id, `created_at` kept, `updated_at` = now); the live row keeps its id and project and takes the incoming kind, title, content, vector and `valid_from` (default today); its confidence resets to 55 whatever `incoming.confidence` says (spec §10.3). Audits `superseded` on the copy and `supersede` on the live row. Throws when the row is not active.
  - `schedule(activeId, incoming, embedding, reason): MemoryRow` — a `scheduled` row with `superseded_by` → the active id; the active row is untouched. Audit `schedule`.
  - `merge(id, { title?, content?, embedding?, confidenceDelta, material }, reason): MemoryRow` — confidence clamped to 0..100, `last_reviewed_at` = now, `updated_at` moves only when `material`; `embedding` undefined keeps the vector, `null` clears it. Audit `merge`.
  - `restore(supersededId): MemoryRow` — swaps kind, title, content, confidence, `valid_from`, vector, `source_conversation_id` and `recorded_by` between the superseded row and its live row; the live id stays live. Two `restore` audits. Throws when the row is not superseded.
  - `remove(id, reason): string[]` — deletes the row and every row pointing at it through `superseded_by` (superseded copies and scheduled values, recursively), children first; one `remove` audit per row with `before`, all with the same `at`. A missing id returns `[]`.
  - `undelete(id): MemoryRow[]` — undoes the last `remove` that took `id`: re-inserts that call's chain (rows of that `at` linked to `id` through `superseded_by`) from `before_json`, parents first, every column as it was (vectors from the audit's number arrays, so byte-equal); one `restore` audit per row, reason `undelete`. Throws when `id` is present, was never removed, or when its latest audit row (any action, by `at` then rowid) is not a `remove`: a row expired or promoted after its delete was undone stays gone. In the chain, only rows whose latest audit row is a `remove` at that same `at` come back, so a row restored, moved, expired or promoted since is never overwritten by the old snapshot. Review rounds 1 and 2 of stage 5 (spec §10.2: a wrong delete is restorable by one command).
  - `move(id, project): MemoryRow` — moves an active row and its chain; throws on a superseded or scheduled row; one `move` audit per moved row.
  - `promoteDue(today): MemoryRow[]` — scheduled rows with `valid_from <= today` **and a `superseded_by`**, in `valid_from` then id order: each supersedes its active row (reason `scheduled`) and is then deleted (audit `promote`). Since M3 Task 1 a parentless scheduled row is left alone (no write, no audit). Returns the live rows.
  - `dueUnlinked(today): MemoryRow[]` — the parentless scheduled rows with `valid_from <= today`, in `valid_from` then id order. The worker (M3 Task 4) saves each through `saveMemory` and then calls `dropPromoted`.
  - `dropPromoted(id): void` — deletes one scheduled row, audit `promote`, reason `saved`, `before` = the row. Throws when the row is missing or not scheduled.
  - `expireSuperseded(today, days = 90): number` — deletes superseded rows whose `updated_at` date is more than `days` before `today`, audit `expire` each.
  - `audit(memoryId): AuditEntry[]` — oldest first, `before` / `after` parsed from the JSON.
- `normalizeText(s)` (lower-case, anything not a letter or digit to a space, collapsed, trimmed), `wordSet(s)` (words of 3+ characters), `overlap(a, b)` (Jaccard, 0 when both empty). Used by the save state machine's distance rules (Task 5).

From `src/memory/search.ts`:

- `type EmbedOf = ((text) => Promise<Float32Array | null>) | null`, `type MemoryHit = MemoryRow & { score, cosine: number | null }`, `const COSINE_FLOOR = 0.35`.
- `cosine(a, b)` — 0 when either vector has no length; throws `RangeError` on different lengths.
- `searchMemories(store, embedOf, { query, project, limit = 5 }): Promise<MemoryHit[]>` — see §1. Without a query vector it asks `keyword` for `limit` hits and reads each by `get`, so `N` in `1 − position/N` is the number of hits returned, at most `limit`. Used by context injection (Task 6), `commons memory search` (Task 7) and the save state machine's candidate ranking (Task 5).

Users: the save state machine (Task 5) writes only through `insert`, `supersede`, `schedule`, `merge`; context injection (Task 6) reads through `searchMemories`; the CLI (Task 7) uses `list`, `get`, `restore`, `remove`, `move`, `audit` and `searchMemories`; the hourly worker (M3) calls `promoteDue`, `dueUnlinked` + `saveMemory` + `dropPromoted`, and `expireSuperseded`.

M6 stage 1b (Task 4):

- `type AuditSource = "cli" | "dashboard" | "correction" | "reflection" | "maintenance"`; `class MemoryConflictError extends Error { readonly liveId: string | null }`.
- Every audit-writing method takes a trailing `source?: AuditSource`: `insert(input, embedding, state?, supersededBy?, source?)`, `supersede(…, reason, source?)`, `schedule(…, reason, source?)`, `merge(…, reason, source?)`, `remove(id, reason, source?)`, `restore(id, source?)`, `undelete(id, source?)`, `move(id, project, source?)`, `promoteDue(today, source?)`, `dropPromoted(id, source?)`, `expireSuperseded(today, days?, source?)`. Each audit row the call writes gets one `memory_audit_meta(audit_id, source)` row; no source, no meta row. `memory_audit.reason` keeps its values.
- `correct(id, { title?, content, valid_from? }, embedding, today, source = "correction"): { live, superseded } | { scheduled }` — active rows only, else `MemoryConflictError` with `liveId` = the row's `superseded_by` (the live row of a superseded copy, the parent of a scheduled one); a missing id throws `not found`. `valid_from` (default `today`) after `today` inserts a scheduled row under the active one (audit `schedule`, reason `correction`), else supersedes now (reason `correction`). Kind, project, confidence, source conversation and `recorded_by` stay the row's; the title defaults to its own.

## 3. Decisions not in the plan, and why

- **Audit `before_json` / `after_json` carry the whole row, with the vector as a plain JSON array** (spec §10.1: the whole row, so a wrong change is restorable). A 1,536-float vector is about 15 KB per audit row, twice for a change; see §5.
- **Keyword queries are the query's words, each quoted, joined with `OR`.** Raw text into FTS5 `MATCH` is a syntax error on quotes, parentheses, `AND`, a leading hyphen; quoting each normalized word makes any input safe, and `OR` keeps recall (a row matching one of three words still scores), leaving precision to `bm25` order and to the cosine term. An empty query returns `[]` without touching FTS.
- **`supersede` keeps the live row's `project`** and ignores `incoming.project`: candidates come from the project plus global, and the spec says a global fact moves to a project only when the user says so, never through a save.
- **The superseded copy keeps the old `created_at`** (the value's history) and gets `updated_at` = now, which is what `expireSuperseded` measures the 90 days from.
- **A promoted scheduled row is deleted after the supersede** (audit `promote`, the row in `before`). The three states have no "done" value, and leaving it `scheduled` would promote it again on the next run; the value lives on under the active id.
- **A scheduled row with no `superseded_by` is not promoted by the store** (M3 Task 1; it used to become active directly, skipping reconciliation). The store only lists it (`dueUnlinked`) and deletes it once a save has taken its value (`dropPromoted`), so the promotion is "exactly as a save would" (spec §10.2).
- **`move` moves the chain** (superseded copies and scheduled values) with the live row, so `restore` and `promoteDue` never cross projects. Since stage 5 review round 1 only an active row can be moved (a moved history row split its chain, and a moved scheduled row lost the move at promotion), and every chain row gets its own `move` audit; a chain row keeps its `updated_at`, which for a superseded row is the time `expireSuperseded` counts from.
- **Nested transactions join the outer one** (`db.isTransaction`): `promoteDue` calls the private `replace` (the body of `supersede`) inside its own transaction, and a throw anywhere rolls back the whole run.
- **`searchMemories` drops score-0 rows** (no vector, or another dimension, and no keyword hit): nothing matched them. Rows above the floor with no keyword hit are kept at `0.7 × cosine`.
- **A stored vector of another dimension than the query vector, or one holding NaN, is treated as no vector** (`cosine: null`, keyword term only), as `docs/modules/llm.md` §6 asked; `cosine` itself throws on a dimension mismatch so a caller never gets a silent wrong number.
- **Masking happens once, where text comes in.** `redactSecrets` is not idempotent (`TOKEN=abcdef…uvwx` masks again to `TOKEN=***`), so `move`, `restore`, `promoteDue` and a `merge` without text write stored text back unchanged; `supersede` and `promoteDue` share a private `replace` that takes already-masked values (review round 1).
- **Keyword-only scores are `1 − position/N`** over the FTS hits (`N` = number of hits), so the best hit is 1 and no hit is 0; the plan's `rank` reads as the position, since raw `bm25` values are negative and unbounded.
- **`AuditEntry` is exported** as a named type; the plan inlined it in `audit`'s signature.

- **The source rides a private field set for the duration of the public call** (`as(source, fn)`, restored in `finally`), read by `writeAudit`, instead of threading a parameter through every private helper. The store is synchronous, so no other call can interleave.
- **`correct` does not mask the stored title again**: a correction without a title keeps the stored (already masked) one, and the schedule path inserts with an identity mask; only the given title and content are masked.
- **`correct` keeps the row's confidence** where a `conflict` save resets it to 55: the plan pins it kept.

## 4. How to test

```bash
npm test
```

Passing output ends with `Test Files  16 passed (16)` and `Tests  196 passed (196)` (14 memory-store, 9 memory-search; 173 before this stage). After M3 stage 1: `Test Files  18 passed (18)`, `Tests  265 passed (265)` (17 memory-store). Both files run on `openDb(":memory:")`; the store tests inject `redactSecrets` as `mask` and a settable clock, the search tests a fake `embedOf` mapping four strings to fixed 3-dimension unit vectors and anything else to `null`. Also run `npm run typecheck` and `npm run check` (both print nothing) and the no-build import check, which must print nothing and exit 0:

```bash
node -e "import('./src/memory/search.ts')"
```

## 5. Known limits

- **FTS5 tokenizer: `unicode61`, no stemming.** "deploys" does not match "deploy", "ran" never matches "run"; a query must share a surface word with the row. `unicode61` splits only on non-alphanumeric characters, so a run of CJK, Thai or similar text without spaces is one token: only a query containing that exact run matches, and a single word inside a Chinese sentence never does. The keyword term is therefore nearly useless outside space-separated scripts, and search there rests on the cosine term alone.
- **`OR` keyword matching is binary in the vector score.** A row that matches one common word of a five-word query gets the full `0.3` keyword credit, the same as a row matching all five; `bm25` only orders the keyword-only path. With many rows sharing a stop word ("the" is not removed), the keyword term stops discriminating.
- **Cosine runs in JavaScript over every visible row on every search.** `visible` reads all active and scheduled rows of the project plus global, including their vectors (about 6 KB each at 1,536 dimensions), into memory, then a dot product per row. Measured in review: 35–70 µs per row including the read and the `Float32Array` copy, so the 300 ms request-path budget is gone at roughly 4,000–5,000 visible rows, and search above a few thousand memories per project fails open with `x-commons-context`. The fix at that point is a candidate pre-filter (keyword hits plus recent rows) or quantized vectors, not this module as written. The keyword-only path does not have this cost: it reads `limit` rows by id.
- **The audit table grows by about two full rows per change, vectors included.** A 1,536-dimension vector is 15 KB of JSON; a store with heavy merge traffic carries most of its size in `memory_audit`. Nothing prunes it.
- **Restore after a later merge.** `restore(s)` swaps values with the live row as it is now, so when the live row was merged after the supersede, the merged value (not the value that superseded `s`) ends up in the superseded row, restorable by a second `restore`; the intermediate value that the merge replaced is in the audit log only. Restore never looks at who superseded whom in time: it is a swap with the live id.
- **Two scheduled rows pointing at one active row.** `promoteDue` takes them in `valid_from` then id order and each supersedes in turn, so the later-dated (or, on the same date, the higher id) wins and the earlier value becomes a superseded copy with one hour or less of life as the live value. Nothing warns that two futures were scheduled for the same memory.
- **A parentless scheduled row past its date stays `scheduled` until the worker runs** (M3 Task 4: at worker start and hourly). Until then it renders as `since <date>` and is not a reconciliation candidate. `dueUnlinked`, `saveMemory` and `dropPromoted` are separate calls, not one transaction: a crash between the save and the drop leaves the row to be saved again next run (the save then finds its own copy as an exact repeat, `unchanged`).
- **One bad row stops `promoteDue`.** A scheduled row whose `superseded_by` points at a row that is no longer active (only reachable by hand-editing the database, since `remove` deletes the chain and `supersede` keeps the live id) throws, and the whole run rolls back; nothing is promoted until it is fixed.
- **`expireSuperseded` measures from `updated_at`, by calendar date.** A `restore` touching the superseded copy resets its clock; a `move` does not. Rows deleted by `expireSuperseded` (audit `expire`) are not restorable by `undelete`, which only undoes `remove`.
- **No vector dimension or model is recorded with a row.** A change of embedding model leaves every old vector silently scored as "no vector" once the dimension differs, and silently compared when it happens to match (`docs/modules/llm.md` §5). Re-embedding is the only repair.
- **`VACUUM` desynchronises `memories_fts`** (external-content table on an implicit rowid): any code that runs it must follow with `insert into memories_fts(memories_fts) values('rebuild')`. Nothing here runs `VACUUM`.
- **With a query vector, `searchMemories` asks `keyword` for `rows.length` hits**, so a vector search is a full FTS pass over the visible rows in addition to the vector pass; the `limit` only cuts the final list.
- **Masking is the caller's `mask`.** With `trajectory.mask_secrets: false` the store writes text as given, and a vector embedded from the unmasked text is stored beside it: masking happens at write, and the embedding passed in is whatever the caller computed. Callers must embed the masked text (Task 5).

- **`MemoryConflictError.liveId` is the refused row's `superseded_by` as stored**; it is not re-read, so a caller that acts on it later (the dashboard's 409) may find that row changed meanwhile.

## 6. What the next stage needs to know

- Build one `MemoryStore` per server with `recordStore.mask.bind(recordStore)` (or `(t) => recordStore.mask(t)`); never pre-mask or truncate before calling it. Embed the masked text: `store.mask(text)` is `RecordStore.mask`, so mask first, embed, then `insert`.
- The save state machine: `candidates(project)` is already most-recently-updated first, so the "200 most recent" rule is `.slice(0, 200)`. `supersede` for `conflict` (confidence becomes 55; `incoming.confidence` is ignored there), `merge(id, { confidenceDelta: +5, material }, "same")` for `same`, `schedule` when `valid_from` is in the future, `insert` for `distinct`. `supersede` and `restore` throw on the wrong state: catch and report, do not retry.
- `_unassigned` is a project string on `MemoryInput.project`, never a scope: pass it to `insert` for a conversation with unknown project; `candidates`, `visible`, `keyword` and `searchMemories` treat it as "global only".
- `searchMemories` with `embedOf: null` never calls anything; with an `embedOf` that returns `null` it falls back the same way (Review Focus 2). Bind `embed` from `llm.ts` as `(text) => embed(deps, { provider, model, text, timeoutMs })`; the 300 ms request-path budget must wrap the whole `searchMemories` call, since the embedding call is inside it.
- `MemoryHit.state` is `"scheduled"` for a future value: render it as "(from <valid_from>)" (spec §10.2). Scores are only comparable within one search.
- The hourly worker (M3 Task 4) calls `promoteDue(today)`, then for each row of `dueUnlinked(today)` a `saveMemory` with `{ kind, title, content, project, valid_from, confidence, source_conversation_id, recorded_by }` built field by field from the row and `today` as the save's date, then `dropPromoted(row.id)`; then `expireSuperseded(today)`. The row's text is already masked and `redactSecrets` is not idempotent, so a save through a masking store would degrade a stored `TOKEN=abcdef…uvwx` to `TOKEN=***`; that was the risk when this was written, and Task 4 avoided it: `maintain` saves through an identity-mask store (worker.md §2). `today` is the UTC date `new Date().toISOString().slice(0, 10)`.
- `audit(id)` entries have `before` / `after` as parsed rows (vectors as number arrays); `commons memory audit <id>` can print them as is. A removed row's last audit holds its whole row in `before`, enough to re-insert it by hand, but there is no `undelete`.
