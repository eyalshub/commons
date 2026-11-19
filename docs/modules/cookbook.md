# Module: cookbook (chef agent, Stage 4)

Spec: `docs/superpowers/specs/2026-11-17-chef-agent-design.md`. Plan: `docs/superpowers/plans/2026-11-17-chef-cookbook-tools.md`. Agent home: `docs/agents/chef/AGENTS.md`.

## 1. What it does

A local SQLite corpus of Food.com recipes and Wikibooks Cookbook pages, built once by the user, and three read-only queries over it that the `/tools` mount serves. Every answer cites its source and carries `corpus { imported_at, recipes, pages }`; no match is `{ found: false, corpus }`.

## 2. Exports

`src/tools/cookbook/import.ts`:
- `csvRecords(chunks)` / `parseCsv(text)`: RFC 4180, streamed (the real CSVs are ~300 MB each).
- `parsePyList(s)`: Food.com's Python list literals.
- `ingredientKey(s)`: lowercase, single spaces, last word singular (`ies`→`y`; `oes`/`ches`/`shes`/`xes`/`sses` lose `es`; else one `s` unless `ss`; a final `ie` becomes `y`, so cookie/cookies and berry/berries meet). Used on both the corpus and the user's words; changing it needs a re-import.
- `recipeUrl(id, name)`, `wikibooksUrl(title)`, `parseWikibooksParse(json)` (MediaWiki `action=parse` → plain text: block ends and `<br>` become newlines; edit links, styles and scripts dropped; entities decoded).
- `buildCorpus({ recipesCsv, interactionsCsv, pages, out, now })`: interactions first (rating 0 = no rating, skipped), then recipes streamed in file order, pages in title order (a duplicate title keeps the first); writes `out.tmp-<pid>` and renames it over `out`.

Schema: `recipes(id, name, minutes, tags_json, ingredients_json, steps_json, n_ratings, avg_rating)`, `recipe_ingredients(recipe_id, key, name)` (one row per distinct key per recipe; indexes on `(key, recipe_id)` and `(recipe_id, key)`, both covering), `recipes_fts(name)` and `pages_fts(title, text)` with `tokenize='porter unicode61'`, `pages(title, kind, url, revid, text)`, `meta(imported_at, recipes, pages, sha256_recipes, sha256_interactions)`.

`src/tools/cookbook/cookbook.ts`: `openCookbook(path, maxChars)` (read-only; a missing file throws `cookbook not found: <path>`; a file without the covering `(recipe_id, key)` index throws `... rebuild it ...`, and serve answers the tools 503 until it is rebuilt) → `dishLookup`, `pantryMatch`, `cookbookRead`, `info`, `close`.
- `dishLookup { dish, limit }`: FTS AND of the words over recipe names, best 500 by rank then id. `base`: keys in ≥ 0.5 of them, sorted by count then name, shown with the most used spelling. Top-rated: avg ≥ 4.5 and ≥ 3 ratings. `improvements`: keys not in base whose top share − all share ≥ 0.15, sorted by `count_top` then name. `versions`: by rating (unrated last), ratings count, id; kept when the Jaccard of ingredient keys with every kept one is < 0.7. `low_confidence` under 10 matches. Shares rounded to 2 decimals.
- `pantryMatch { ingredients, max_missing, limit }`: keys the corpus never uses go to `unknown_ingredients` (the user's spelling); `coverage` gives, per known word, how many recipes use its key (exact key: "chicken" does not reach "chicken breasts", and the number shows it); candidates come only from known non-staple keys (staples alone → `found: false`) and must use at least 2 of them (1 when only one is given; when no recipe uses 2, recipes with the rarest of them, by `coverage`), then recipes with ≤ `max_missing` ingredients outside the pantry and the staples (salt, pepper, black pepper, water, oil, vegetable oil, olive oil, butter, sugar, flour, all-purpose flour); ordered by pantry keys used (staples included, as in the returned `used`; most first), missing, rating (unrated last), ratings count, id. No recipe → `{ found: false, unknown_ingredients, coverage?, corpus }` (`coverage` when any word is known).
- `cookbookRead { topic }`: FTS AND of the words over pages (`match: "all"`); when nothing has every word, OR with `match: "partial"` and `matched_terms` (the words the page has); `bm25` with title weight 10, then title; the best page cut to `maxChars`, up to 3 `other_titles`, `cite { source: "wikibooks", title, url, revid, license: "CC BY-SA 4.0" }`.
- User text reaches MATCH only as quoted words (letters, digits, `'`), so FTS syntax never throws.

## 3. Decisions

- **Porter stemming** in both FTS tables, so "braise" finds "Braising" and "pancake" finds "pancakes".
- **Recipes streamed in file order**, not sorted by id: the import never holds 230k rows in memory; the same file still gives the same rows.
- **An improvement can rest on one recipe** when few top-rated versions exist; `count_top` / `of_top` show it, and the prompt quotes them.
- **A recipe counts an ingredient once** even if it lists it twice.

- **Pantry on the real corpus** (2026-11-17, 231,636 recipes): ordering by missing alone put "freezing eggs" first for eggs+tomato+onion+feta and took 8 s; requiring 2 used words, ordering by words used, and a covering `(recipe_id, key)` index give "afghan eggs and tomato", "spinach and feta omelet", "shakshuka" in 448 ms (typical pantry 40 ms, dish 14–68 ms). Rebuilt and re-measured the same day after the fallback: that 4-word pantry 480–770 ms warm (3.8 s on a cold file cache), "chicken rice" 7 ms; the fallback (eggs + caviar) drives from the rarest word only, 74 ms (from all words it took 1.5 s).
- **Pantry speed** (review 2026-11-17): on a synthetic 2M-row corpus a common pantry word took 2–3 s on serve's thread before candidates stopped coming from staples. Measure on the real file before enabling; if a call is still over ~100 ms, move the queries to a worker like the dashboard reader.

## 4. Tests

`npx vitest run test/cookbook-import.test.ts test/cookbook.test.ts` (fixture corpus `fixtures/cookbook/`: 6 shakshuka versions, 3 pancakes, 2 egg-and-tomato, 1 rated only 0; pages Braising and Cuisine of Israel). The mount: `test/tools.test.ts`, the `cookbook` tests.

## 5. The user's one-time steps

See `docs/agents/chef/AGENTS.md`, "Left for the user". `scripts/import-cookbook.ts pages` sends one request every 2 s with `maxlag=5`; a 429, 5xx or `maxlag` error (MediaWiki can send it in a 200 body) waits Retry-After or 10–160 s, 5 retries at most; any other API error stops the import. A rebuild replaces the file by rename: on Windows stop `serve` first (it holds the file open).

Layout (2026-11-19): the files live in `src/tools/cookbook/` (`import.ts`, `cookbook.ts`, and `schema.ts` with the three tools' input schemas, OpenAPI paths, `cookbookCall` and the probe line, moved out of the tool server). `src/tools/cookbook/AGENTS.md` says how to build the corpus and use the tools.
