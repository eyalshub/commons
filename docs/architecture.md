# Commons: how the system fits together

What exists today, in one page. Each part links to its module page in `modules/`, which holds the exports, decisions, tests and limits. Milestone history: [`stages.md`](stages.md) and [`archive/`](archive/README.md); open work: [`roadmap.md`](roadmap.md). Updated 2026-12-08 (schema 8).

## 1. What it is

A gateway the user runs on their own machine, between their clients and the model providers they pay for, on their own keys. It records every call, remembers across conversations, routes between models by price and need, guards the day's spend, and serves a dashboard. Nobody but the user holds the keys or the data.

- **Clients:** Claude Code (Anthropic Messages, `mode: agent`), Open WebUI (OpenAI Chat, `mode: chat`, the daily UI), promptfoo evals (`clients.eval`, chat mode), curl. LibreChat is parked ([`research/librechat/`](research/librechat/README.md)).
- **Providers:** any Anthropic-kind or OpenAI-kind URL in `commons.yaml` (OpenRouter in daily use, Anthropic, OpenAI, Ollama).
- **One process, one file:** `npx commons serve` (port 4000, loopback only) runs the gateway, the reflection worker, discovery, the daily backup and the dashboard over one SQLite file (`<data_dir>/commons.db`, `node:sqlite`, WAL). The CLI reads the same file without the server. TypeScript runs directly on Node ≥ 22.18; no build step. Dependencies: `zod`, `yaml` only.

## 2. Surfaces of `serve`

| Path | What | Module |
|---|---|---|
| `POST /v1/messages`, `/v1/messages/count_tokens` | Anthropic format | [server](modules/server.md) |
| `POST /v1/chat/completions` | OpenAI format | [server](modules/server.md) |
| `GET /v1/models`, `GET /health` | model list (catalog + aliases), liveness | [server](modules/server.md), [discovery](modules/discovery.md) |
| `/p/<provider>/v1/...` | the same routes scoped to one provider (its catalog and discovered models) | [server](modules/server.md), [discovery](modules/discovery.md) |
| `POST /v1/hooks/claude-code` | Claude Code `SessionEnd` hook: reflect this conversation now | [worker](modules/worker.md) |
| `/tools/...` | OpenAPI tool server: `reach_*` (agent-reach), `dish_lookup`, `pantry_match`, `cookbook_read` (chef); each off until enabled | [tools](modules/tools.md), [cookbook](modules/cookbook.md) |
| `/_commons/` | the dashboard: one-time token → cookie, Host pinned, read worker thread | [dashboard-api](modules/dashboard-api.md), [ui](modules/ui.md) |

## 3. The request path

`src/server.ts`, per POST, in this order. Every step fails open unless it says otherwise; Commons's own work is bounded so it never makes the client slower or pricier than a plain passthrough.

1. **Profile.** The token (`x-api-key` or `Bearer`) picks a client profile (`clients.*`); with `require_token` an unknown token is a 401. Chat-mode profiles get their own identity, turns, side-call handling and memory. → [profiles](modules/profiles.md)
2. **Parse.** zod per endpoint; the parsed object is forwarded as parsed. Bad body → 400 in the client's own error shape. → [server](modules/server.md)
3. **Identity.** Conversation = the client session id (header, `metadata.user_id`, or a chat id header in chat mode), else a hash of system + tools. Project from `x-commons-project` or the working directory. → [redact-and-identity](modules/redact-and-identity.md)
4. **Route.** A catalog name or alias resolves to a provider model; unknown names pass through to the format's default provider (cost unknown). `commons-auto` binds the conversation to one model for 24 h (sliding). In chat mode with `routing.smart`, the first message picks a tier by free rules, then a classifier (`classifier_timeout_ms` 6000), with at most one upgrade later (regenerate or correction), and `routing.explore` sends a share of new chats to a peer model; every decision is a `route_decisions` row. With `routing.ladder` the first message picks a model family and rung, and with `routing.jev` the Jev router decides first messages and checks every turn (the ladder classifier is its fallback; details in [smart-route](modules/smart-route.md)). `routing.read_agent` sends an `@read` message to the OpenClaw read agent ([router](modules/router.md)). → [router](modules/router.md), [smart-route](modules/smart-route.md), [config-and-catalog](modules/config-and-catalog.md)
5. **Spend guard.** Today's spend over `spend.warn_usd` writes one event a day; over `spend.hard_usd` plus today's "Allow more" is a 403 `spend_cap`. `count_tokens` is free. The check runs before step 4's model calls (classifier, Jev), so a refused request pays for none. → [stable-base](modules/stable-base.md)
6. **Fallback.** For a tier alias: a cooled model is skipped; on 429 / 5xx / no connection before the first byte, the next warm model of the tier answers once (never a third call); per-model cooldown from `Retry-After`. On a bound chat whose request only adds tool results, `routing.tool_worker` answers, `routing.max_tool_rounds` caps the rounds and `routing.tool_result_max_chars` trims each result ([smart-route](modules/smart-route.md)). → [fallback](modules/fallback.md)
7. **Context.** When memory is on and the request opens a turn: up to `inject_limit` memories (hybrid cosine + BM25, dedup, byte budget) as a `<commons_memory>` block appended to the newest user message, never to `system`; earlier turns' blocks are re-inserted byte for byte so the provider's prompt cache survives. Chat mode also gets today's date line. → [context](modules/context.md), [memory-store](modules/memory-store.md)
8. **Forward.** Same format: the body byte for byte except the model, the memory blocks and the usage flags. Anthropic client on an OpenAI-kind model: translated both ways, streaming included. The stream is piped as it arrives and parsed on a copy. No gateway retry. → [forward](modules/forward.md), [translate](modules/translate.md)
9. **Record.** One masked row per request: bodies per `store_bodies` (it governs the SQLite columns only: the conversation's JSONL line always carries `request.new` and `response.content`), delta, usage (absent = NULL, never 0), served model and provider, reported cost, latency split, typed error, request shape (tool count and sizes); events for decisions outside the row. → [record-and-turns](modules/record-and-turns.md), [evidence](modules/evidence.md), [redact-and-identity](modules/redact-and-identity.md)
10. **Turns.** A person's text opens a turn; a non-`tool_use` stop closes it; tool calls join their results by id. Side calls (no tools) open nothing. → [record-and-turns](modules/record-and-turns.md)

## 4. In the background

- **Reflection worker:** a conversation quiet for `quiet_minutes` (or ended by the hook) is reflected in turn-aligned chunks into memories; web tool results are withheld; `memory.skip_projects` are never reflected. Saves reconcile through a judge into three states (`active`, `scheduled`, `superseded`), never overwriting a value. → [worker](modules/worker.md), [reflect](modules/reflect.md), [memory-save](modules/memory-save.md)
- **Commons's own calls** (reflection, judge, embedding, classifier, compare, dashboard) go straight to providers through `llm.ts`, recorded with `origin = 'commons'` and a `purpose`, and priced as overhead apart from the client's spend. → [llm](modules/llm.md)
- **Discovery** refreshes provider model lists (`discover: true`) every `refresh_hours`. → [discovery](modules/discovery.md)
- **Backup:** a daily online copy of `commons.db`, newest N kept. **Engine runs:** each process records its version, config hash and price snapshot, so old rows keep their prices. → [stable-base](modules/stable-base.md), [evidence](modules/evidence.md)
- **Outside agents** (OpenClaw today) run beside Commons as providers: `session_user` passes the conversation id to the agent, `strip_tools` keeps the client's tools from it. Setup and contracts: [`deploy/agents/`](../deploy/agents/AGENTS.md); the provider flags: [forward](modules/forward.md).

## 5. Reading the data

- **Dashboard** (`/_commons/`): Overview, Inbox, Conversations, Memories, Reflection, Models, Cost, Routing (savings and regret, the ladder, Jev), Errors, Tools, Compare, Annotations, Settings. A banner above every page shows the memory sensors' open alerts. Metrics are one function each over covering indexes and never read bodies. → [metrics](modules/metrics.md), [dashboard-api](modules/dashboard-api.md), [ui](modules/ui.md)
- **CLI** (`src/cli.ts`): `init`, `serve`, `dashboard`, `cost`, `memory …`, `reflect`, `compare`, `eval`, `eval-retrieval`, `baseline` and `baseline diff`, `judge` (re-grades routing outcomes with a strong model) and `check` (the private-material scan). → [cost-and-cli](modules/cost-and-cli.md), [memory-cli](modules/memory-cli.md), [compare](modules/compare.md), [eval](modules/eval.md), [baseline](modules/baseline.md)
- **Evals outside the repo's dependencies:** promptfoo through the gateway ([`../evals/promptfoo/AGENTS.md`](../evals/promptfoo/AGENTS.md)).

## 5b. Measuring and guarding (newer parts)

- **Memory sensors** (memory Stage 1): five counters a day (turns detected, reflections run, candidates extracted and admitted, embedding success) and two alerts (`sensor.no_turns`, `sensor.embed_failing`); `GET /sensors` and the dashboard banner. → [sensors](modules/sensors.md)
- **`commons judge`:** the routing outcome judge, not the memory save judge: it re-grades a sample of ladder chats and feeds the Routing page's agreement table. → [judge](modules/judge.md)
- **Guardrail Atlas:** built so far is layer-one refusal detection (`src/guardrails/detect.ts`) and the `guardrails:` config section; **not wired in** (no table, sensor or command yet). → [guardrails](modules/guardrails.md)

## 6. Vocabulary

- **Conversation:** requests sharing a client session id (or the system + tools hash). Not "session" or "chat" in code.
- **Turn:** from a person's message to the response whose stop reason is not `tool_use`.
- **Request:** one HTTP call through Commons, inside a turn. **Side call:** a request without tools (titles, summaries).
- **Tool call:** a `tool_use` joined to its `tool_result` in the next request.
- **Memory:** one durable fact, preference, procedure or contact, with a title and a state.
- **Trajectory:** the recorded requests of one conversation, with deltas, usage and cost.
- **Profile:** a named client token with a mode (`agent` or `chat`).
- **Tier:** `fast`, `code`, `deep` and the like in the catalog; an alias `pick:`s a tier.

## 7. Rules the code keeps

- **Never pricier than passthrough:** the cache-read share of a replayed trajectory through Commons is not lower than plain passthrough (`test/replay.test.ts`). Nothing is injected into `system`.
- **Never slower without bound:** request-path work is bounded and fails open; errors carry a typed `{ code, owner, retry }`.
- **No silent loss:** a conflicting memory supersedes, never overwrites; a failed reflection parse or save is counted as a failure, never as "nothing to remember".
- **Unknown stays unknown:** absent usage is NULL; an unpriceable row has cost unknown, never $0.
- **Secrets never stored:** bodies are masked (configured keys, then pattern rules) before storage and before truncation. Keys live in `.env`, referenced as `$NAME`.
- **Private material stays out:** `npm run check` fails on markers of the confidential parent folder.

## 8. Where to read next

- Change code: `src/AGENTS.md` (file → job → module page), then the module page, then the folder's tests (`test/AGENTS.md`).
- Plan new work: `roadmap.md`, `handoff.md`, `process.md`, and `research/integrations/AGENTS.md` for outside ideas.
- Why something was built the way it was: the milestone's spec and plan in `archive/` (history, not kept up to date) and its rows in `stages.md`.
