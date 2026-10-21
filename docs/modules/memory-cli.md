# Module notes: memory cli

Files: `src/cli.ts` (the `memory` command), `src/server.ts` (the context-failure record fix). Tests: `test/cli.test.ts` (7 appended), `test/server.test.ts` (one assertion added to the existing database-throw test). Plan: Task 7 of `docs/superpowers/plans/2026-10-20-m2-memory.md`; spec §14, §10.1.

## 1. What it does

`commons memory` lists, shows, searches, adds, deletes, restores and moves memories in the SQLite file of `data_dir`, the way `cost` reads it: no server needed, no provider key needed except for an optional judge or embedding call.
`add` goes through `saveMemory`, so a CLI write is reconciled, masked and audited exactly like any other save; every other subcommand is one `MemoryStore` call.
The server now records `delta.context = { status: "error", items: [] }` when `ensureConversation` or `applyContext` throws, so the row says what the header said.

## 2. What it exports and who uses it

`src/cli.ts` still exports nothing. New subcommands, all loading the config with `allowMissingKeys`:
- `memory list [--project P | --global | --unassigned] [--state active|scheduled|superseded]`: no flag = every row; `--project P` = rows of P only (not global); `--global` = `project is null`; `--unassigned` = `_unassigned` rows. Two scope flags at once exit 2; an unknown state exits 1 naming it.
- `memory show <id>`: every column as `name: value` (`embedding: N dims` or `null`), then `audit:` and one line per audit entry, `at  action  reason`.
- `memory search <query> [--project P]`: `searchMemories` with limit 5; without `--project` it searches global only (the unknown-project rule). Keyword-only unless `memory.embedding` is set and that provider has its key.
- `memory add --kind K --title T --content C (--project P | --global) [--from YYYY-MM-DD]`: prints `<outcome> <id>  judge: <judge>` from the `SaveDecision`. Neither or both of `--project`/`--global` exit 2 with usage; a bad kind or date exits 1 naming the flag. `recorded_by = "cli"`.
- `memory delete <id>` (prints every removed id: the row and its chain), `memory restore <id>` (a superseded id; prints the live id), `memory move <id> (--project P | --global)` (prints the moved row's line).
- Row line: `id  state  kind  project|global  valid_from  title: content`, content cut to 80 characters plus `…`.
- Exit codes: 2 for usage (missing subcommand, id, scope or required flag), 1 for a missing database (every subcommand but `add`), a missing id (`memory <id> not found`) or a store refusal (`memory <id> is active, not superseded`).

## 3. Decisions not in the plan, and why

- **Module doc is `memory-cli.md`, not `memory.md` and `llm.md`.** Stages 3 to 5 already wrote `memory-store.md`, `memory-save.md` and `llm.md`; a `memory.md` would repeat them. This page covers only what Task 7 adds.
- **`list` without a scope flag lists every project**, and `--project P` lists P's own rows without the global ones: `list` shows where a row lives; `search` is the one that shows what a conversation in P would see (P + global).
- **The judge is silent unless the judge model's provider has a key** (a `async () => null` judge), and the embedding is null unless the embedding provider has one. `loadConfig` with `allowMissingKeys` leaves the key empty, and calling a provider with an empty key would only add a 401 row to the record.
- **`add` creates `data_dir`** (as `serve` does); every other subcommand fails with `no memories yet at <path>` when the database does not exist, like `cost`, and creates nothing.
- **Judge and embedding calls from the CLI are recorded under `cv_commons`**, the same conversation `serve` uses for its own calls (llm.md).
- **Server fix (carried from the stage 4 review):** the catch now sets `ctx = { body, header: "memory=0; status=error", status: "error", items: [] }`; the header and the record both read `ctx`, so the throw path is no longer the one path with no `context` field.

## 4. How to test

```bash
npm test
```

Passing output ends with `Test Files  18 passed (18)` and `Tests  244 passed (244)` (237 before this stage plus 7 cli tests; the server change is one more assertion in an existing test). The cli tests spawn `node src/cli.ts` in a temp `data_dir` with a fast-tier judge model whose key variable is unset, so every judge is silent and there is no embedding; the supersede for `restore` and the `_unassigned` row are seeded with `MemoryStore` directly, since the CLI cannot produce either without a judge or the reflection worker. Also `npm run typecheck` and `npm run check`, both silent.

## 5. Known limits

- **No `--limit` on `search` and no paging on `list`**: search returns at most 5, list returns everything.
- **`add` cannot produce a conflict without a judge key**: with a silent judge a same-title, different-value save becomes a second row (Review Focus 1); fixing it then means `delete` plus `add`, or `restore`.
- **`show` prints the audit's action, reason and time, not its before/after JSON**; read `memory_audit` for the full values.
- **`delete` removes the row's chain too** (its superseded copies and scheduled values), as `MemoryStore.remove` does; there is no single-row delete.
- **`promoteDue` and `expireSuperseded` never run from the CLI**: a scheduled row stays scheduled until something calls them (M3's reflection pass).
- Same concurrency caveat as `cost`: the CLI opens the database read-write with no `busy_timeout`, so a collision with a `serve` write can raise `SQLITE_BUSY`; the error prints and the command exits 1.

## 6. What the next stage needs to know

- M3's reflection worker writes through `saveMemory` with `recorded_by` and `source_conversation_id` set; the CLI's `recorded_by = "cli"` tells the two apart in `show`.
- A reflected row with no project lands in `_unassigned`; `list --unassigned` plus `move <id> --project P` is the review path for them.
- `commons reflect` (spec §14) belongs next to `memory` in `cli.ts`; the `ownCalls(config, records)` helper already builds the judge and embedding deps with the key checks.
