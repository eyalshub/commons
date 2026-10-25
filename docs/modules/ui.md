# Module notes: the dashboard UI (M6 stage 4)

Files: `ui/index.html`, `ui/app.js`, `ui/style.css`, `ui/lib/{format,url,chart,json-view,api,view}.js`, `ui/pages/{overview,inbox,conversations,conversation}.js`, `ui/vendor/` (Preact, htm, `LICENSES.md`, two `.d.ts`), `.gitattributes`. Tests: `test/ui-lib.test.ts` (17), `test/xss.test.ts` (4), helper `test/helpers/vnodes.ts`. Plan: Tasks 17–18 of `docs/superpowers/plans/2026-10-22-m6-evidence-chat-dashboard.md` (D1, D2, Review Focus 4); M6 spec §7, §10.4–10.5, §12 (XSS, UI), §13 step 2; API: `dashboard-api.md`, `metrics.md`.

## 1. What it does

The browser side of `/_commons/`: static ES modules served by `createDashboard` from `ui/`, no build step, Preact + htm vendored (D2), every file `// @ts-check` and type-checked by `npm run typecheck`.
A shell (left navigation, hash routes, `/` and `j`/`k`, light and dark from the OS, polling ≤ 10 s while visible) and four pages: Overview (with the LibreChat / Open WebUI / agent comparison, D1), Inbox (with the week's `memory_baseline` sample), Conversations and the conversation detail.
Recorded text reaches the DOM only as Preact text children; JSON is built as nodes, never parsed as HTML.

## 2. What it exports, and who uses it

Pure modules (no DOM at import; tested in vitest, imported by later stages under these names):
- `ui/lib/format.js`: `money(usd)` (null, undefined, NaN, ±Infinity → `"unknown"`; below $0.01 four significant digits, else two decimals, half away from zero; negatives keep their sign, `-$1.50`; -0 is `$0.00`), `dayBuckets(rows, tz)` → `[{ day, rows }]` by the local day of `at`, gaps between the first and last day filled; also `localDay(iso, tz)`, `localMidnight(date, tz)` (DST-correct instant), `dayRange(from, to)`, `when(iso, tz)` (`YYYY-MM-DD HH:MM`, `—` for none), `browserTz()`, `num`, `ms`, `pct`, `bytes`, `metricText(name, value)` (unit from the §8 name: `_usd`, `_ms`/`_ms_pNN`, `_rate`/`_share`/`_split`, `flag_rate` per 100 turns; `n/a: <reason>`), `spendText(known, unknownRows)` (`$1.50 + 2 unknown`, `unknown (3 rows)`, never `$0` for unknowns).
- `ui/lib/url.js`: `readState(search)` → `{ key: value }` (empty values dropped), `writeState(state)` → `"?a=1"` or `""`; `route(hash)` → `{ page, id, state }` for `#/<page>[/<id>]?<filters>`; `link(page, id?, state?)`.
- `ui/lib/chart.js`: `line`, `bar`, `stackedBar`, `sparkline`, each `(data: { title, labels, series: [{ name, values: (number|null)[] }], format? }) → { svg, table }` (vnodes; colours from classes `s0`…`s5`; a missing or non-finite value breaks a line and draws a zero bar, its table cell says `unknown` with `format: money`; a lone point is a zero-length segment drawn as a dot by the round cap; bars draw values ≥ 0, a negative draws nothing while the table keeps it; a line's domain spans its values and zero and y is clamped inside the frame; empty data draws an empty frame and a header-only table); `scale(domain, range)`.
- `ui/lib/json-view.js`: `jsonView(value)` (a `<details>` tree, open two levels; strings shown unescaped between quotes), `bodyView(body, { fullHref, name })` for `requests/:id`'s `{ text, truncated, length }` (JSON tree when it parses, else `<pre>` text; over 1 MiB of characters the first 1 MiB plus a Blob download of all of it; a server-cut body links `requests/:id?full=1`); `VIEW_LIMIT`.
- `ui/lib/api.js`: `get(path, query)` (empty values left out; a 503 is tried once more, as `dashboard-api.md` §6 asks), `post(path, body)` (`Content-Type: application/json`; the browser adds the Origin), `ApiError { status, message }` with the server's `error` text (401 says to open a fresh `commons dashboard` link), `href(path)`, `API`.
- `ui/lib/view.js`: `html` (htm bound to Preact's `h`), `table({ columns, rows: [{ key, href?, cls?, cells }], empty })` (each `td dir="auto"`; a row with `href` opens on click and its first cell is the `a[data-row]` that `j`/`k` move between; numeric headers align with `num` cells), `Load` (props `load`, `view(data, reload)`, `poll`: loads on mount, every `POLL_MS` = 10 s while `document.visibilityState` is visible, again when the tab becomes visible, never two at once, keeps the last answer under an error), `ErrorBox`, `empty(text)`, `facts(pairs)`, `figure({ svg, table })` (chart plus its table behind a `<details>`), `whenCell(iso, tz)`.

Page modules (each exports its page and its pure table model):
- `ui/pages/overview.js`: `Overview`; `view({ overview, metrics, cost })` (the page body, exported for the XSS test); `topTable(top)` (cost through `spendText`, so an all-unknown conversation reads `unknown (n rows)`); `profileTable(profiles)` (columns `librechat`, `openwebui`, `agent` always, then other profiles such as `commons`, sorted; rows requests, turns, cost, the six context statuses as count and share of the profile's statuses, open flags); `metricTiles(metrics)`; `D1_COLUMNS`. Reads `overview`, `metrics` and `cost?group=day` for `range` (1d / 7d / 30d in the URL, default 7d) and `tz`.
- `ui/pages/inbox.js`: `Inbox`; `inboxSections(inbox, tz)` → eight `{ key, title, table }` in §7.1 order (unassigned, open flags, new error codes, warnings, `ui_memory`, parked, splits) and the `memory_baseline` sample last; `sectionView`.
- `ui/pages/conversations.js`: `Conversations`; `conversationTable(items, tz)`; `toQuery(state, tz)` (URL filters → API query; `from`/`to` are local dates sent as the instants that bound them, `to` included; `limit` 50).
- `ui/pages/conversation.js`: `Conversation` (first page of `conversations/:id`, then "Load the next 50 requests" appends `?cursor=<next>`); `mergePages(pages)`; `requestView(r, tz)`, `toolView(tc)`, `eventView(e, tz)`.
- `ui/app.js`: `PAGES` (the navigation: the four pages above; Memory, Reflection, Cost, Models & routing, Errors, Annotations & eval, Settings say which stage builds them); `PageProps = { id, state, tz }`.

## 3. Decisions not in the plan, and why

- **htm 3.1.1 is Apache-2.0, not MIT** (the plan and brief say "two pinned MIT files"): its `package.json` and `LICENSE` say Apache-2.0. Vendored unchanged with the full Apache text in `LICENSES.md`; Apache-2.0 allows it. Preact 10.29.8 (the current 10.x, 2026-08-01) is MIT.
- **`checkJs` stays off in `tsconfig.json`; every `ui/` script starts with `// @ts-check`** (a test enforces it, `ui/vendor` excepted). With `checkJs: true` the include of `scripts` would type-check `scripts/check-no-private-material.mjs` too. `tsconfig.json` gained `allowJs`, `ui` in `include`, `ui/vendor/*.js` in `exclude`, and `lib` `DOM`, `DOM.Iterable`, `DOM.AsyncIterable` (Node's `ReadableStream` iteration in `src/` keeps compiling) and `ES2023.Intl` (`roundingMode`). The vendored files are typed by two small `.d.ts` beside them (TypeScript resolves `x.module.js` to `x.module.d.ts` first), so the minified code is never read.
- **`.gitattributes`: `ui/vendor/*.js -text`**, so `core.autocrlf` never rewrites the vendored bytes and their SHA-256 in `LICENSES.md` holds after a checkout.
- **Overview reads `GET overview`** (its `profiles` answer, D1) rather than `metrics?group=profile` as the plan's Task 18 line says: `overview` already has requests, turns, cost, context split and open flags per profile with every configured profile present, which is what the comparison shows (the brief asked for it this way). §8 tiles come from `metrics` (all names, the range's values, warnings at the configured thresholds); the trend is the spend-per-day stacked bar from `cost?group=day`, since the API has no previous-window values.
- **Hash routes** (`#/conversations/<id>?filters`): the server serves `index.html` only at `/_commons/` (a path like `/_commons/conversations` is a static 404), so the page and its filters live in the hash, which also keeps them in history and bookmarks.
- **Preact without hooks**: only `preact.module.js` was approved, and hooks are a separate file; state lives in two small class components (`Load`, the conversation timeline) and request bodies are fetched by a third when asked.
- **Actions on the conversation detail**: "view the rebuilt forwarded body" is built (a GET). Flag and compare are not: the plan places flag-from-any-detail in Task 21 and compare in Task 20 (spending, with the cap's confirmation).
- **JSON strings show unescaped** between quotes: a prompt reads as written (line breaks, quotes, Hebrew), so the view is for reading; the exact JSON is the `?full=1` download.
- **Polling** applies to Overview, Inbox and the Conversations first page; a later page (a cursor in the URL) and the detail are not polled, so the rows under the reader do not move.
- **Spend facts on Overview**: a `Total` through `spendText` (known sum, unknown rows beside it) and the three buckets labelled "(known)": the API counts unknown rows for the window, not per bucket, so a per-bucket "unknown" cannot be told.
- **XSS test reach**: there is no DOM in vitest (no new dependency), so `test/xss.test.ts` walks the vnode trees the views build (function components called; class components constructed and rendered in their first state, review round 1; a test sets `Conversation`'s state to a page full of payloads and checks its `render()`) and checks that each payload is a text child, no node carries `dangerouslySetInnerHTML`, no `script`/`img`/`textarea`/`style` element exists, every `href` starts `#/` or `/_commons/`, and handlers are functions; plus a grep over `ui/` (vendor excepted) for `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `dangerouslySetInnerHTML`, `document.write`, `eval(`, `new Function`, `style=`. The browser pass confirmed the same in the DOM (no `img`, `script` or `b` element from seeded payloads).

## 4. How to test

```bash
npm test
```

Review round 1: `Tests  573 passed (573)` (money and chart edges, the class-component XSS test; the static no-cache check joined an existing security test). Stage 4: `Test Files  36 passed (36)`, `Tests  570 passed (570)` (552 before; Task 17 adds 8 in `ui-lib.test.ts` and 2 in `xss.test.ts`, Task 18 adds 7 page-model tests and the hidden-arm test). `npm run typecheck` and `npm run check` print nothing after their header.

Browser pass (§12 UI), as run for this stage: a scratch `commons.yaml` (a keyless local provider on an unused port, `memory.enabled: false`, `librechat` and `openwebui` chat profiles), a file database seeded with `seed()` from `test/helpers/seed.ts` (600 requests, 40 conversations) plus XSS payloads in one turn prompt and one memory, `node src/cli.ts serve --config <it>`, the printed one-time URL in the in-app browser. Walked: Overview 7 d and 30 d, Inbox, Conversations with a profile filter and a Hebrew text search, a conversation detail with a request's delta, bodies and rebuilt forwarded body; keys `/` (focuses the search), `j`/`k` (row focus, visible ring), Enter (opens the row); light and dark; polling seen as one `conversations` call per 10 s. No spending action exists on these pages. Contrast of the token pairs (WCAG ratios): light text 16.9, muted 7.4, link 6.8, warning 8.3, error 7.8, chart marks ≥ 4.1 on the panel; dark text 14.6, muted 8.2, link 8.9, warning 9.9, error 9.4, chart marks ≥ 6.0.

## 5. Known limits

- `preact.module.js` ends with a `sourceMappingURL` comment and the map is not vendored: devtools ask for it and get a 404, and vitest prints "An error occurred while trying to read the map file" (a warning, tests pass).
- `bodyView`'s 1 MiB limit counts characters, not bytes; the server already cuts bodies at 1 MiB of UTF-8, so the Blob path is reached only by a value built in the page.
- `j`/`k` move between `a[data-row]` links of every table on the page in document order (the Inbox's sections are one sequence).
- Timeline paging was checked by the merge test, not in the browser: the seeded conversations have 15 requests each, under one page.
- The cold first call after serve starts (Overview 30 d, `metrics`) can take seconds on a large database; the page shows "Loading…" until it answers.
- The Overview trend is the daily spend chart only; tiles have no previous-period comparison.

## 6. What the next stage needs to know

- A page is `({ id, state, tz }) => vnode` registered in `PAGES` (`ui/app.js`); the stage 5/6 placeholders there are the slots. Keep the model pure and exported beside the page (no DOM at module top) so vitest can import it, and add XSS cases for new recorded text to `test/xss.test.ts` (`expectTextOnly`).
- Use `Load` for a polled or one-shot read, `table` for lists (give rows an `href` to get click, Enter and `j`/`k`), `facts` for details, `empty` with a sentence saying what fills the list, `whenCell`/`when` with `tz` for times, `money`/`spendText` for costs, `figure(chart(...))` for charts.
- Filters: inputs named like the API's query keys, a submit that writes `link(page, null, state)`; the field with `data-search` is what `/` focuses. Send local dates through `localMidnight` (see `toQuery`).
- Writes: `post(path, body)`; show `ApiError.message` as is (a 409 names the live memory or the spend cap). Spending actions must say what happens and what it may cost and ask first (§7.2); none exists yet.
- No `style=` or inline scripts (CSP): colour and layout through classes in `style.css`, which defines the light/dark tokens.
- Memory links already point at `#/memories/<id>` (Inbox, context candidates): stage 5's detail page should read that id.
