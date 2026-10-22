# Module notes: redact and identity

Files: `src/redact.ts`, `src/identity.ts`. Tests: `test/redact.test.ts`, `test/identity.test.ts`. Plan: Tasks 4–5 of `docs/superpowers/plans/2026-10-20-m1-passthrough-and-record.md`; spec §13 and §9 step 2.

## 1. What it does

`redact.ts` masks secrets in a string: Commons's own configured keys literally and fully, then ten regex rules in a fixed order (URL password, env assignment quoted and unquoted, JSON field, CLI flag, Authorization header, Cookie header, PEM block, JWT, vendor prefix), each replacing the captured value with first 6 + `…` + last 4 (or `***` under 18 characters).
`identity.ts` decides which conversation a request belongs to: the client's session id when it sends one, else a hash of the system prompt and tools; it also names the client from `user-agent` and the project from a header or the working directory in the system prompt.
Both are pure functions with no I/O; the request path (Task 9) calls them on every request, the record store (Task 6) calls `redactSecrets` before writing any body.

## 2. What it exports and who uses it

From `src/redact.ts`:
- `redactSecrets(text: string, ownSecrets?: readonly string[]): string`. Used by the record store (Task 6) on every stored body and, later, on every memory (M2). `ownSecrets` is the list of `providers.*.key` values from the config.
- `redactCount(text, ownSecrets?): { text, count }` (M6 Task 3): the same masking, and how many values were masked (each own-secret occurrence and each rule match; a Cookie header counts once). `redactSecrets(t, own) === redactCount(t, own).text`. `RecordStore.write` sums it into `request_meta.redactions`.
- `maskToken(value: string): string`: `***` under 18 characters, else first 6 + `…` + last 4. Used by `redactSecrets`; exported so log lines can mask a value the same way.

From `src/identity.ts`:
- `type ClientName = claude_code | codex | other`.
- `type Identity = { conversationId, conversationKey, sessionId?, client, clientVersion?, project?, source?, projectSource? }`. M6 Task 3: `source` is `session_header` (`x-claude-code-session-id` or `session-id`), `metadata` (session from `metadata.user_id`) or `key` (the system + tools hash); `projectSource` is `header` (`x-commons-project`), `cwd` (from the working-directory line) or `none`. `identify` always sets both; they are optional only so pre-M6 `Identity` literals still type-check (evidence.md §3). M6 stage 2 adds `source` `chat` / `chat_header`, `projectSource` `profile` and `firstTextHash?` (set by the server in chat mode; see profiles.md).
- `conversationKey(system: unknown, tools: unknown): string`: hex sha256 of `canon(system) + 0x1f + canon(tools)`, keys sorted, `cache_control` dropped at every depth, a string system normalised to one text block.
- `identify(headers, body, format: Format, profile?: Matched | null): Identity`: `headers` is `Record<string, string | string[] | undefined>` with lower-case names, as `node:http` gives them. Used by the request path (Task 9) to find or create the conversation row. M6 stage 2: with a `mode: chat` profile the session id comes from the profile's `session_header` or the base headers (never `metadata.user_id`), the key is `chatKey` over system, tools and the first person text, and the project is the header's or the profile's; without a profile or with an agent profile nothing changes (profiles.md §2).
- `chatKey(system, tools, firstPersonText): string` and `firstPersonText(body): string` (M6 stage 2): the chat key of §6.2 and the person text of the first user message.

## 3. Decisions that were not in the plan, and why

- **Group offsets come from `matchAll` with the `d` flag, not from a `replace` callback.** The plan said `text.replace(re, fn)` using `indices`, but a replace callback never receives indices (only the match, the captures and the match offset). `maskGroup` iterates `matchAll`, takes `m.indices[group]`, and rebuilds the string from slices. Same effect: one pass over the whole text, no replacement string, the group replaced at its own offset (the `TOKEN=TOKENabc…` row proves it).
- **The env rule is two regexes** (quoted and unquoted values) instead of one with an alternation, so each has exactly one value group. Quoted covers `"`, `'` and `\"`, consumes `\.` escapes and newlines inside the value; the unquoted value stops at whitespace, quotes, backslash, `;` and `,`.
- **The quoted-env test value is longer than the plan's.** The plan's `"two words here ok"` is 17 characters, which spec §13 masks as `***`, yet the plan expected `two wo…k ok`. The test uses `"two words here, look ok"` (23 characters) and keeps the plan's expected output.
- **CLI flag names may contain `-`** (`--api-key x`); the plan's `\w*` would have missed the most common form. Lower-case flag names only.
- **The JSON rule masks the whole value**, so `{"authorization":"Bearer X"}` becomes `Bearer…uvwx`; the plan only required `…uvwx`. Since review round 1 it captures the quote delimiter (`"` or `\"`) like the env rule, so JSON serialised inside a JSON string is covered too.
- **Cookie values are masked pair by pair** (`session=abcdef…uvwx; x=***`), including `Set-Cookie` attributes like `Path=/`, which become `Path=***`. Over-masking a cookie attribute is harmless; a rule that knew the attribute names would be longer.
- **Vendor prefixes need 10 or more characters after the prefix**, so already-masked values (`sk-ant…uvwx`) and ordinary words are never re-masked. `xox` is matched as `xox[a-z]-`.
- **A header whose value contains `,` counts as sent twice.** The plan's test only passed an array, but `node:http` joins duplicate headers with `, ` into one string, so the server would never see an array for these names. Session ids and project names do not contain commas.
- **`metadata.user_id` is read only for `format === "anthropic"`**, as the spec says; this is the one place `format` affects the session id.
- **`metadata.user_id` comes in two forms.** Claude Code 2.1.302 sends a JSON string `{"device_id", "account_uuid", "session_id"}` (seen in the Task 10 live smoke); older clients send `user_x_session_<uuid>`. `identify` tries `JSON.parse` first and takes a string `session_id` (cut at 128 like a header), then falls back to the `session_<uuid>` regex. The header still wins over both.
- **OpenAI format takes the `system` and `developer` messages as the system prompt** for both the key and the project lookup, since an OpenAI body has no `system` field. Without this every Codex conversation without a session id would share one key.
- **Project paths are split on `/` and `\`**, trailing separators and `\r` are dropped, so `C:\Users\me\proj\shop`, `/home/me/shop/` and CRLF system prompts all give `shop`.

## 4. How to test

```bash
npm test
```

Passing output ends with `Test Files  5 passed (5)` and `Tests  75 passed (75)` (2 scaffold, 16 config, 7 catalog, 43 redact, 7 identity). Also run `npm run typecheck` (prints nothing) and `npm run check` (prints nothing). No-build import path: `node -e "import('./src/redact.ts').then(()=>import('./src/identity.ts'))"` must exit 0. No test prints a secret-looking value; test names are case labels.

## 5. Known limits

Handled since review round 1 (each has a table row): JSON fields inside a JSON string, with `\"` delimiters (an Anthropic `tool_result` content holding a file, an OpenAI `tool_calls[].function.arguments`); a double-quoted env value containing an escaped quote (`KEY="ab\"…"`); a quoted env value spanning a newline; an unquoted env value ending at `;` or `,`; `Set-Cookie` through the one `\bCookie:` rule.

Secret shapes not covered:
- Lower-case or mixed-case env names (`api_key=…`, `ApiKey=…`) and names where the keyword is not last (`KEY_ID=`, `TOKEN_FILE=`), by design of spec §13 (names must be upper case, ending in the keyword).
- Values only in YAML or TOML form (`password: hunter2hunter2hunter2`) and `key: value` with a colon in general; only `=`, JSON `"k":"v"`, headers and CLI flags are covered.
- JSON values that are not a string (`"token": 12345678901234567890`) or that span a nested object (`"credentials": {...}`).
- JSON escaped more than once (`\\\"password\\\"`, a JSON string inside a JSON string inside a JSON string) and, in the once-escaped form, a value that itself contains an escaped quote: the value is cut at the inner `\"` and the rest stays visible.
- A quoted env value is masked up to the next matching quote, across newlines; a `KEY="` with no closing quote on its line can swallow text up to a later quote in the body (over-masking, not a leak).
- Vendor tokens without a listed prefix (Stripe `rk_`, Twilio, SendGrid `SG.`, Google OAuth `ya29.`), AWS secret access keys (no prefix), database connection strings without `user:pass@`, and hex or base64 blobs with no context.
- A JWT or vendor key glued to a word character on the left (`idsk-…`) fails the `\b` check. A PEM body whose header and footer names differ is not matched.
- A value split across two JSON strings, or across a tool call and its result, is masked in neither half.
- `maskToken` keeps 10 characters of any value 18 or longer, including PEM bodies and own secrets inside other rules' matches (own secrets themselves are fully `***`). For a 20-character token, half of it stays visible; that is the spec's rule, not a bug.
- A quoted env value ending in a lone backslash before the closing quote (`KEY="C:\dir\"`) is not matched since review round 2: the backslash now always consumes the next character, which keeps an unclosed `KEY="` followed by many backslashes linear instead of exponential (tested with 40 backslashes under 100 ms).
- Over-masking: any JSON key containing `key` (`monkey`, `primary_key`, `keyboard`, `public_key`; the JSON rule has no `PUBLIC` exception, only the env rule does) has its string value masked; any upper-case `…KEY=` assignment too (`PUBLIC_` is the only exception). Cookie attributes (`Path=/`) are masked.
- Each rule is a separate pass, so ten passes over a body; fine for request bodies (a 40,000-character text is in the tests), untested at megabytes.

Identity:
- The working-directory regex `(?:Primary )?[Ww]orking directory: (.+)` takes the first match and the rest of that line. It misses a path on the next line, a label with a colon-less form (`cwd /x/y`), a localised label, a path in quotes or backticks (`Working directory: \`/x/y\`` gives `` y` ``), and any later label in the same prompt. A path whose last segment is `.` or `..` is returned as is. If Claude Code renames the label, the project becomes undefined everywhere; a header is the robust path.
- The project is read from whatever `identify` is given; the "resolve once at the first request" rule (spec §9) is the caller's job (Task 6/9).
- `conversationKey` hashes `undefined` and `null` system or tools the same way, and does not drop any field other than `cache_control` (a tool description that changes mid-session changes the key; the session id keeps the identity, as the spec intends).
- `client` only knows `claude-cli` and `codex_exec` user-agents; everything else is `other`. The spec's instruction to verify which signal a current Claude Code sends and record it in the README belongs to the server stage, when real traffic is available.
- Header lookup assumes lower-case names (as `node:http` provides); a caller passing `X-Commons-Project` gets undefined.

## 6. What the next stage needs to know

- Call `redactSecrets(body, ownKeys)` on the serialised JSON string **before** any truncation and before writing to SQLite or JSONL; never on a parsed object (the escaped-quote rule exists because tool arguments arrive JSON-encoded inside strings). `ownKeys` = every `providers.*.key` from the loaded config, filtered to non-empty.
- The inbound client credential (`x-api-key`, `Authorization`) must be dropped from the headers before anything is stored or logged; `redactSecrets` is a safety net, not the mechanism.
- Pass `req.headers` from `node:http` straight to `identify`; it already handles the joined-duplicate form. Pass the validated body and the inbound `Format`.
- `Identity.conversationId` is the primary key for the conversation row and the trajectory file name (`<data_dir>/trajectories/<conversation_id>.jsonl`); it is `cv_` + 22 base64url characters, safe as a file name. Store `conversationKey` and `sessionId` on the row as well (spec §9 step 2).
- `project` is `undefined`, never `null`, when unknown; the store should write SQL `NULL`.
- Both modules are synchronous and allocation-only; no caching is needed.
- M6 stage 2: profile tokens join the provider keys in the own-secret list (`ownSecrets(config)` in `src/profiles.ts`), so a token pasted into a chat is stored as `***`.
