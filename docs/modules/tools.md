# Module: tools (M7.5, the tool server)

Spec: `docs/archive/specs/2026-10-26-tool-server-design.md` (D1–D4 as proposed). Plan: `docs/archive/plans/2026-10-26-m7.5-tool-server.md`, Tasks 1–3, one stage.

## 1. What it does

Commons serves six HTTP tools under `/tools`: three reach tools (`reach_read`, `reach_search`, `reach_subtitle`; §1–§7 below) and three cookbook tools for the chef (`dish_lookup`, `pantry_match`, `cookbook_read`; see "Chef cookbook tools" below and `cookbook.md`). Each family is mounted only when its `tools.*.enabled` is set. They are described by an OpenAPI 3.1 document that Open WebUI and LibreChat register once by URL. Each reach call is one `agent-reach` subprocess with an argument list (never a shell), validated input, a bounded run time and a bounded output size; valid agent-reach JSON on stdout is the response, status 200, whatever the exit code. The UIs run the tool loop and record the call as a `tool_calls` row; Commons records one `tool` event per run and nothing else, and the three names are withheld from reflection by default.

## 2. What it exports, and who uses it

From `src/tools/` (the cookbook family's exports are in `cookbook.md` and the "Chef cookbook tools" section below; `server.ts`: `TOOLS_PREFIX`, `ToolsDeps`, `Tools`, `openapiDocument`, `createTools`; `reach/reach.ts`: everything reach, including `createReach`, the slot and the `doctor` probe; `openapi.ts`: the shared `op` helper):

- `TOOLS_PREFIX = "/tools"`; `REACH_HOSTS` (`github.com`, `youtube.com`, `youtu.be`, `reddit.com`, `redd.it`, `v2ex.com`, `bilibili.com`; a subdomain counts, D4); `SEARCH_CHANNELS` (`github`, `youtube`, `reddit`, `bilibili`, D3).
- `type RunResult = { stdout, stderr, code: number | null, timedOut }`; `type Runner = (args: string[], timeoutMs: number) => Promise<RunResult>`, rejecting only when the process could not be spawned or `maxBuffer` was exceeded (the message is the stderr head or the spawn error).
- `type ToolsDeps = { config: Config; event?: (e: EventInput) => void; run?: Runner }`; `type Tools = { handle(req, res): Promise<boolean>; probe(): Promise<string> }`.
- `execFileRunner(command): Runner` (§7): `execFile(command, args, { timeout, maxBuffer: 4 MB, windowsHide: true, env })` with `env` exactly `{ PATH, HOME, USERPROFILE, APPDATA, LOCALAPPDATA, SystemRoot, TEMP, TMP }` from `process.env` where present plus `PYTHONUTF8: "1"`; a non-zero exit resolves with its code, a kill on the timeout resolves `timedOut: true`. Used by `serve` (`cli.ts`).
- `openapiDocument(serverUrl, mounted)`: `openapi: "3.1.0"`, `servers: [{ url }]`, POST paths for the mounted families only; the reach family's three are keyed `/reach_read`, `/reach_search`, `/reach_subtitle`, each with `operationId` (= the recorded tool name), a description that says what the tool is for and is not, a JSON request body schema with its `required` list, and `responses.200`.
- `truncateItems(doc, maxChars)`: every `items[].text` cut to `maxChars`; `truncated: true` added to the document when any was cut; the document untouched otherwise.
- `reachArgs(tool, input, timeoutS)`: `reach_read` → `["read", url, "--timeout", s]`; `reach_search` → `[channel, "search", query, "--limit", n, "--timeout", s]`; `reach_subtitle` → `["youtube", "subtitle", url, "--lang", lang, "--timeout", s]`.
- `createTools(deps): Tools`. `handle` returns `false` for any path outside `/tools` and `/tools/…`. Under it: `matchProfile` (the gateway's two headers) null → 401 `{ error: "a client profile token is required" }` and an `auth` event `tools.auth`, whatever `require_token` says; `GET /tools/openapi.json` → the document with `servers[0].url = http://<Host header>/tools`; `POST /tools/<operationId>` → zod validation (400 `{ error: "<field>: <message>" }`, body over 64 KB 413, not JSON 400), then a FIFO slot (`concurrency` wide; a wait past the deadline is a 504 and the slot is handed back), then the runner with the remaining time; `timedOut` or the deadline → 504 `{ error: "agent-reach did not answer within <timeout_s> s" }`; a rejection or stdout that is not a JSON object → 502 `{ error: <stderr head (500 chars) | rejection message | "no JSON on stdout"> }`; else 200 `truncateItems(doc, max_chars)`. Anything else under the prefix (`GET /tools`, `/tools/`, unknown ops) → 404 JSON. Every response has `content-type: application/json` and `cache-control: no-store`. Validation: `url` ≤ 2048 chars, parses, `http:`/`https:`, no username or password, hostname equal to a `REACH_HOSTS` entry or ending in `.` + entry; `channel` ∈ `SEARCH_CHANNELS`; `query` 1..500 chars, not starting with `-` (agent-reach would read it as an option); `limit` int 1..20, default 5; `lang` `/^[a-zA-Z][a-zA-Z-]*(,[a-zA-Z][a-zA-Z-]*)*$/` (no code starts with `-`, for the same reason), ≤ 64, default `he,en,en-orig`. The URL handed to agent-reach is the normalized `new URL(url).href`, not the raw string, so Python's parser sees the host Node checked (raw, `https://github.com\@evil.com/` reads as `github.com` in Node and `evil.com` in Python). A slot granted at or after the deadline answers 504 without a run (`execFile` with a timeout of 0 would run unbounded, a negative one throws).
- Events (through `ToolsDeps.event`, i.e. the sink): per POST that reached the runner one `{ kind: "tool", code: "tools.reach", json: { tool, ms, ok, exit, client } }` (`ok` = 200 and the document's `ok === true`; `exit` null on a timeout or a rejection); every 502 and 504 also `{ kind: "error", code: "tools.failed", owner: "commons", retry: "unknown", message }`; every 401 `{ kind: "auth", code: "tools.auth", owner: "client" }`.
- `probe()`: one `run(["doctor"], 10_000)`; `result.version` in its JSON → `tools: agent-reach <version>`, anything else → `tools: agent-reach NOT found (<reason>)`; never throws. `serve` prints it once after the listen block.

Elsewhere: `Config.tools: ToolsConfig = { reach: { enabled (false), command ("agent-reach"), timeout_s (60, int ≥ 1), max_chars (20000, int ≥ 100), concurrency (4, int 1..32) } }` (`config.ts`, with the `tools:` block in the sample yaml and `commons.example.yaml`); `memory.withheld_tools` default gains `reach_read`, `reach_search`, `reach_subtitle`; `EventKind` gains `"tool"` (`events.ts`); `ServerDeps.tools?: Tools` and the `/tools` prefix tried first in `createServer`, before `/_commons` and the gateway, read per request (`server.ts`); `readJson(req, limit?)` is now exported from `dashboard/http.ts`; `serve` sets `deps.tools` only when `tools.reach.enabled` (`cli.ts`); `startCommons` takes `tools?: Partial<ToolsConfig["reach"]>` and `runner?: Runner` and mounts as serve does (`test/helpers/mock-upstream.ts`).

## 3. Decisions not in the plan, and why

- **The `/tools` dispatch in `createServer` landed in Task 1, not Task 2.** The plan's Task 1 tests go through `startCommons`, which can only reach `/tools` once `createServer` dispatches it; Task 2's dispatch test therefore passed at its red step and stands as the regression test that the gateway and the dashboard still answer with tools mounted.
- **`readJson` is exported from `dashboard/http.ts` with a `limit` parameter** (spec §14 offered the export) instead of a 15-line copy; the dashboard's own limit is unchanged.
- **The events line went into `docs/modules/evidence.md`**, where every previous `EventKind` addition is recorded; the plan named `docs/modules/events.md`, which does not exist.
- **The 502 body for a non-JSON stdout with a non-empty stderr is the stderr head**, as the plan's handler text says; "no JSON on stdout" only when stderr is empty.
- **A slot waiter whose deadline passes answers 504 at the deadline**, not when the slot is finally granted, and hands the slot back whichever of the grant and the deadline lands first (the spec's "a call that waited past the timeout is a 504 like a slow run").
- **Three fixes from the stage's own whole-branch review (a fourth commit, after the plan's three):** the URL is passed as its normalized `href` (the Important finding: a raw backslash before `@` passes Node's host check but Python's `urlparse` reads another host, so agent-reach would read it through Jina/Exa against D4); `lang` codes may not start with `-`; a slot granted at or past the deadline is a 504 without a run. Each with a test, except the deadline guard, which is a race no test can force deterministically.
- The real binary was run once in the stage (`agent-reach doctor` through `execFileRunner`, Windows, the `.exe` shim on PATH): exit 0, JSON on stdout, `probe()` printed `tools: agent-reach 1.6.0`; a missing command rejects with `spawn … ENOENT`. Tests use the injected fake runner only.

## 4. How to test

```
npx vitest run test/tools.test.ts test/config.test.ts
```

Run `npm test` (the counts are in the run, not here); `npx vitest run test/tools.test.ts` covers this module: openapi, auth, mount off, the tools' validation and argument lists, 200, 200 on exit 1, truncation, 502, 504 with the freed slot, concurrency 1, probe, dispatch, and the cookbook tools. The 504 test takes about 1.5 s, the concurrency test 0.4 s. Gate: `npm test`, `npm run typecheck`, `npm run check`.

## 5. Known limits

- **Events are capped** at 100 per code per UTC hour like every event (`events.capped` afterwards), so a busy hour of tool calls records the first 100 `tools.reach` rows.
- **LibreChat's recorded tool name is unverified**: its agent Actions may record `<operationId>_action_<domain>`; until its move onto the daily compose (M6.5 Task 5) and one captured `tool_calls` row, that spelling is not in `memory.withheld_tools`, so a LibreChat tool result could reach reflection as a `TOOL` line.
- **agent-reach's breaker**: after an upstream failure it pauses a channel for a while and answers `ok: false` with a "paused; retry later" error; Commons passes that through as a 200 with the error intact and does not retry.
- **Channels out of scope**: `web` (Exa, stale copies), `v2ex` search (no search action), and the login-walled platforms (X, Xiaohongshu, Instagram, Facebook, LinkedIn, Boss, Xiaoyuzhou) until the user logs in through their own terminal; adding one is a code change to `SEARCH_CHANNELS` / `REACH_HOSTS`.
- **A timed-out subprocess keeps running** until agent-reach's own `--timeout` or `execFile`'s kill (the same deadline) ends it; its slot is already free, so up to `concurrency` runs plus the stragglers can exist for a moment.
- **No MCP transport** and no memory tools yet; `handle` is plain HTTP only.
- Output is cut by JavaScript string length (UTF-16 units), not bytes or tokens; `max_chars` is per item, not per response, so twenty items can still be 400 000 chars.
- `servers[0].url` trusts the request's `Host` header; on the loopback listener that is the address the UI itself used.

## 6. What the next stage needs to know

- After the merge: `tools: { reach: { enabled: true } }` in the live `commons.yaml`, restart `serve`, expect the line `tools: agent-reach 1.6.0`. Register in Open WebUI (admin → settings → integrations → external tool servers) with `http://host.docker.internal:4000/tools/openapi.json` and the Open WebUI token as bearer; in LibreChat an agent Action from the same URL (`actions.allowedDomains` already lists `host.docker.internal` in `deploy/chat-uis/librechat.yaml`).
- Measures of success §11: one YouTube question yields a `tool_calls` row named `reach_subtitle`; `memory_wrong` dry run shows `TOOL reach_subtitle: [result withheld: web content]`.
- Capture LibreChat's recorded name and add it to the `withheld_tools` default (a one-line follow-up in `config.ts`, plus the README sentence).
- Memory tools (`memory_search`, `memory_add`) go on this mount as a new family folder `src/tools/memory/` (schemas, OpenAPI paths, the call), wired into `SCHEMAS`, `openapiDocument` and `handle`'s POST branch in `src/tools/server.ts`; the auth, body limit, headers and 404 come for free. `src/tools/AGENTS.md` lists the steps.
- A hand-built `Config` literal now also needs `tools: { reach: { enabled: false, command: "agent-reach", timeout_s: 60, max_chars: 20000, concurrency: 4 } }`.

## Chef cookbook tools (2026-11-17)

Spec `docs/superpowers/specs/2026-11-17-chef-agent-design.md` §5.3; the queries are in `docs/modules/cookbook.md`.

- `ToolsConfig.cookbook = { enabled (false), db ("~/commons-data/cookbook.db", ~ expanded), max_chars (20000, int >= 100) }`. `serve` opens the file when enabled; an open error is kept as an `Error` and `serve` still starts.
- `/tools` mounts when reach or cookbook is enabled. `openapiDocument(url, { reach, cookbook })` lists only the mounted operations (default: reach only); a POST to an unmounted one is 404.
- `ToolsDeps.cookbook?: Cookbook | Error`. `dish_lookup { dish 1..200, limit 1..10 = 5 }`, `pantry_match { ingredients 1..30 x 1..60, max_missing 0..5 = 2, limit 1..10 = 5 }`, `cookbook_read { topic 1..200 }`; strings trimmed. No slot or timeout (synchronous SQLite reads). An `Error` corpus is 503 `{ error }`; a query throw is 500; both also emit `tools.failed`.
- One event per cookbook POST: `{ kind: "tool", code: "tools.cookbook", json: { tool, ms, ok, found, client } }`.
- `probe()` prints one line per source: the reach line when reach is enabled or no cookbook is set (the old behaviour), and `tools: cookbook <n> recipes, <m> pages (imported <day>)` or `tools: cookbook NOT found (<why>)`.
- The `memory.withheld_tools` default gains `dish_lookup`, `pantry_match`, `cookbook_read`: recipe JSON is not memory, and reflection would pay to read it.
- `startCommons` takes `cookbook?: Cookbook | Error`; test config literals carry `cookbook: { enabled: false, db: "", max_chars: 20000 }`.


## Layout (2026-11-19)

The code moved from `src/tools.ts`, `src/cookbook.ts` and `src/cookbook-import.ts` into `src/tools/`, one folder per tool family, with no change in behaviour (the same tests pass unchanged apart from their import lines):

- `src/tools/server.ts`: `TOOLS_PREFIX`, `ToolsDeps`, `Tools`, `openapiDocument`, `createTools` (routing, the profile token, body parsing, events, the probe).
- `src/tools/openapi.ts`: `op(...)`, one POST operation of the document.
- `src/tools/reach/reach.ts`: `REACH_TOOLS`, `REACH_HOSTS`, `SEARCH_CHANNELS`, `RunResult`, `Runner`, `execFileRunner`, `REACH_SCHEMAS`, `reachArgs`, `truncateItems`, `reachPaths`, `createReach(reachConfig, run)` → `{ call, probe }` (the FIFO slot, the deadline, the `doctor` probe).
- `src/tools/cookbook/`: `cookbook.ts` and `import.ts` (see `cookbook.md`), and `schema.ts`: `COOKBOOK_TOOLS`, `COOKBOOK_SCHEMAS`, `cookbookPaths`, `cookbookCall`, `cookbookProbe`.

Each folder has an `AGENTS.md` with its tools, how to use them and how to test them.
