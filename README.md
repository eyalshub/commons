# Commons

**A personal AI gateway on your own keys.** Commons runs on your machine between your AI clients (Claude Code, Open WebUI, anything that speaks the Anthropic or OpenAI API) and the model providers. Every call is recorded as a trajectory you own; on top of those records Commons remembers across conversations, routes between models, and shows what it all costs. Keys and data never leave the machine. (This repository is Foundry; the gateway inside it is Commons.)

| | What it does |
|---|---|
| **Record** | Every request and response in SQLite + JSONL: turns, tool calls joined to their results, tokens, cost, secrets masked |
| **Memory** | Project-scoped memories, added by hand or drawn by a reflection worker from finished conversations, injected without breaking the prompt cache |
| **Routing** | `commons-auto` binds a conversation to a model by tier, chats sized by a small classifier with one upgrade and a savings figure; fallback on 429 / 5xx / unreachable before the first byte; `compare` runs one prompt on several models |
| **Any model** | Claude Code served by any OpenAI-compatible model (OpenRouter, DeepSeek, Ollama) through Anthropic↔OpenAI translation; OpenRouter's whole model list discovered |
| **Dashboard** | `/_commons/`: cost, conversations, memory, reflection, models, errors, annotations and eval |
| **Chat UI** | Open WebUI on top of Commons, with per-chat identity, memory and web search through a local SearXNG |
| **Tools** | `/tools`: web read, search and subtitles for any client, served by agent-reach |

**Status:** milestones M1–M7.5 are built and covered by 730 tests (`npm test`). Next on the roadmap: cost-aware routing with a savings metric and spend caps, then evals over live traffic (loop detection, a sampled judge). Design docs live in `docs/` (spec, plans per milestone, one document per module in `docs/modules/`).

Node ≥ 22.18, TypeScript run directly (no build), two dependencies (`zod`, `yaml`). MIT.

## Install

Node 22.18 or newer (the first release that runs TypeScript without a flag). No build step: Node runs the TypeScript sources directly.

```bash
npm install
```

## Set up

```bash
npx commons init
```

Export your provider key first (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `OPENROUTER_API_KEY`): `init` writes `commons.yaml` in the current directory from the example configuration, comments out every provider whose key is not in your environment, and refuses to overwrite an existing file; the local Ollama entry is always on. Keys are referenced as `$NAME` and read from the environment at start; they never land in the SQLite file. `serve` needs the key, `cost` does not. The model names in the generated file are examples: the first `commons cost` prints the exact model ids your agent used, so you can add them to the `models` list with their prices in USD per million tokens and a `tier` for each one (Commons never guesses it from the name). `commons.example.yaml` shows every option, `routing: { fallback: true }` (the default, see "Routing: commons-auto") among them.

## Run

```bash
npx commons serve
```

`serve` loads `commons.yaml` (or `--config path`), fails before opening the port when a referenced key is missing (naming the variable), and prints the lines to set:

```
commons listening on http://localhost:4000
  ANTHROPIC_BASE_URL=http://localhost:4000
  OPENAI_BASE_URL=http://localhost:4000/v1
```

Recordings go to `data_dir` (default `~/.commons`): `commons.db` and one `trajectories/<conversation>.jsonl` per conversation. The port listens on loopback only, and a port already in use exits with `port <n> is in use`. Each completed request prints one line, `<status> <model> <input|cache_read|output> tokens <ms> ms`, so you can watch traffic without running `cost`; bodies and headers are never printed.

## Running every day

**Spend limit.** Every request counts against a daily budget in USD, per local day in `timezone`: client calls of every model, side calls and Commons's own calls (reflection, search embeddings); dashboard actions have their own cap (`dashboard.daily_spend_cap_usd`). A row with an unknown price counts $0.

```yaml
spend:
  warn_usd: 1     # over it: one spend.warn event a day and a red line on the Overview
  hard_usd: 3     # over it: new requests are refused (403 spend_cap); false = no limit
```

Over the limit a request gets HTTP 403 with code `spend_cap` and a message naming what was spent and the limit, so the chat UI or Claude Code shows it; no request row is written. To go on that day, open the dashboard Overview, enter an amount and press **Allow more today**: it raises that day's limit by the amount (a `spend.allowed` event), and the next day starts from `hard_usd` again. Token counts are never refused. 403, not 429, so clients do not retry by themselves.

**Test projects out of memory.** `memory.skip_projects: [model-trial]` keeps every conversation of those projects out of reflection (the worker, `reflect`, `reflect --now` and the SessionEnd hook). A smoke or spike pointed at this database uses its own project name and adds it here; better, it uses its own `data_dir`. Memories already saved are reviewed with `commons memory list --project <p>`, `memory show <id>` (it names the source conversation) and removed with `memory delete <id>` (`memory restore <id>` undoes it).

**Start at logon (Windows).** `scripts/serve.ps1` runs `node --env-file=.env src/cli.ts serve` from the repository, appends its output to `.commons/serve.log`, and restarts it 10 seconds after a crash, up to 5 times in a row. Register it once as a Task Scheduler task for your user:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-serve.ps1
Start-ScheduledTask -TaskName "Commons serve"
```

The task starts hidden at every logon, has no time limit and never runs twice. Close any `serve` you started in a terminal first, or the task's copy exits with `port 4000 is in use`. Stop it with `Stop-ScheduledTask -TaskName "Commons serve"`; remove it with `register-serve.ps1 -Unregister`. The dashboard link: `npx commons dashboard`. Keys stay in `.env` and are never printed; the log holds the request lines and the one-time dashboard link, as the terminal did.

**Daily backup.** With `backup: { dir: ~/commons-backups/db }` (and optionally `keep: 7`), `serve` writes `commons-<YYYY-MM-DD>.db` there at start and checks every hour, using SQLite's online backup (safe while it writes), and keeps the newest `keep` daily files; other files in the folder are left alone. Off when `dir` is not set. To restore: stop the task, copy a backup over `.commons/commons.db`, delete `commons.db-wal` and `commons.db-shm` next to it, start the task.

## Point Claude Code at it

Claude Code must authenticate with an API key, not a claude.ai subscription login (see "Not supported yet"). Then, in the shell that starts it:

```bash
export ANTHROPIC_BASE_URL=http://localhost:4000
```

Whatever credential the client sends is dropped at the edge and replaced with the configured provider's key: it is never forwarded, stored or logged. To tag every session in a repository with a project name, add once to that repository's `.claude/settings.json`:

```json
{ "env": { "ANTHROPIC_CUSTOM_HEADERS": "x-commons-project: <name>" } }
```

OpenAI-format clients use `OPENAI_BASE_URL=http://localhost:4000/v1` instead; the `session-id` header, when the client sends one, keeps a session's requests in one conversation.

## See what it cost

```bash
npx commons cost --last            # the most recent conversation
npx commons cost <conversation>    # one by id
npx commons cost --last --input 3 --output 15 --cache-read 0.3 --cache-write 3.75
```

The table has one line per request with its usage and cost, then two totals: `agent` (the client's own calls) and `overhead` (calls Commons makes for itself; reflection's calls are recorded in the conversation they read, and so is the per-request search embedding (`purpose embedding`, in the client's conversation), while the judge and embedding calls of `memory add` and of promotion are recorded in their own conversation, so `npx commons cost cv_commons` shows them). A `cache hit` line follows: the share of the agent's prompt tokens read from the provider's cache, the first number to check when a conversation costs more than it should. A cost the provider reported wins over the computed one. A model without a catalog price, or a request whose usage the provider did not report, prints `unknown` and is left out of the totals; the override flags price every request at the given rates regardless of model. `cost` reads the SQLite file directly, so it works while `serve` is running, and it does not need the provider keys in the environment.

A large client environment is expensive even with the cache working. Claude Code with 190–397 tools and a 29k-token system prompt sends 200–550k tokens per request; when it changes its own prompt prefix the next request misses the cache, and two such misses cost about $0.90 on Haiku in the M5 smoke. That is the client's prompt, not Commons; check the `cache hit` line before a long session, and keep the tool set small.

## Claude Code on any model

Claude Code speaks the Anthropic format. Commons serves it on two paths, chosen by the kind of the provider behind the model it asks for:

- **Claude models, native.** Put them on an Anthropic-kind provider, for example OpenRouter's Anthropic endpoint: `openrouter-anthropic: { kind: anthropic, url: https://openrouter.ai/api, key: $OPENROUTER_API_KEY }`. The request passes through unchanged, so thinking, `cache_control` and the provider's prompt cache all work, and OpenRouter's reported cost is recorded.
- **Any other model, translated.** Put it on an OpenAI-kind provider (OpenRouter's `https://openrouter.ai/api/v1`, Ollama's `http://localhost:11434/v1`, any OpenAI-compatible URL). Commons translates the request to OpenAI Chat and the answer (JSON or stream) back. Text, tool use, tool results and images are translated; `thinking` blocks and the `thinking` parameter, every `cache_control`, `metadata` and `top_k` are dropped, and so are the provider's `reasoning` / `reasoning_content` deltas in its answers. The cache is the provider's own automatic prefix cache, which the translation keeps hitting because earlier messages always translate to the same bytes. `count_tokens` on such a model answers 404 `not_found_error`. The row stores your request as sent and the provider's answer, usage and cost.

```bash
export ANTHROPIC_BASE_URL=http://localhost:4000
export ANTHROPIC_MODEL=commons-auto                   # or any catalog name
export ANTHROPIC_SMALL_FAST_MODEL=<a fast catalog model>
export ANTHROPIC_DEFAULT_HAIKU_MODEL=<the same fast model>   # newer Claude Code versions read this one instead
```

`commons-auto` prefers a model of its tier that serves the client's format natively and takes a translated one only when the tier has none (see "Routing"). Only this direction is translated: an OpenAI-format client asking for an Anthropic-kind model gets 400 `format_unsupported`; reach Claude models from such a client through OpenRouter's OpenAI endpoint instead.

With memory on and `memory.embedding` set, the query embedding on the request path gets 200 ms of the 300 ms context budget. A slower embedder (a remote one, often) misses it: the search falls back to keywords, the miss is logged `commons.embed_failed` and recorded as an error row (`origin commons`, `purpose embedding`) in the client's conversation. Use a local embedder (Ollama) for vector search on every request.

## Memory

Commons keeps short memories (`fact`, `preference`, `procedure`, `contact`), each with a title, a value and the date it holds from. A memory belongs to one project or is global. The project comes from the `x-commons-project` header (see above): a conversation in project P sees P's memories plus the global ones; a conversation with no project sees global ones only.

When a request opens a turn, up to `memory.inject_limit` (default 5) memories matching the newest person text go into that user message as a data block, never into `system`. The block is stored and put back byte for byte on every later request of the conversation, so the provider's prompt cache still hits. The search is bounded at 300 ms and fails open; the `x-commons-context` response header says what happened (`memory=2; status=ok`). Set `memory.enabled: false` to turn it off; it is off by default when the catalog has no `fast`-tier model and no `memory.judge_model`.

A memory already carried by an earlier turn of the same request is not injected again, and `memory.inject_budget_bytes` (default 32768) caps the bytes of memory items across the conversation's blocks: a turn over it gets no new memories (`status=budget`; in chat mode the block still carries the date), while the earlier blocks are re-inserted whole, so the cache prefix never changes.

A memory is `active`, `scheduled` (a value dated in the future) or `superseded` (an old value, kept as its own row and restorable). A save never overwrites: a value that conflicts supersedes the old one, which stays readable. Whether two values are the same, a conflict or distinct is decided by the judge model (`memory.judge_model`); when it is unreachable the save still completes and never supersedes.

```bash
npx commons memory list [--project P | --global | --unassigned] [--state active|scheduled|superseded]
npx commons memory show <id>                   # every column plus its audit trail
npx commons memory search <query> [--project P]
npx commons memory add --kind fact --title "deploy window" --content "Tuesdays" (--project P | --global) [--from 2026-11-01]
npx commons memory delete <id>
npx commons memory restore <id>                # a superseded value back to live, or undo a delete
npx commons memory move <id> (--project P | --global)
```

`add` refuses without `--project` or `--global`. Search is keyword-only unless `memory.embedding` names an OpenAI-kind provider whose key is set. `delete` removes a memory and its history; `restore` with the same id brings them back from the audit trail. `move` takes the live row, and its history follows. Before its date a scheduled memory is injected marked `(from <date>)`; the worker (below) promotes it within an hour of its date, until then it is injected as current (`since <date>`) next to the value it will replace.

Dates (`since`, `from`, a memory's default `valid_from`, the date reflection is given) follow `timezone` (IANA, default this machine's zone), so a fact said at 01:00 local time is dated that day; timestamps stay UTC.

Memory text is masked like everything else, before it is embedded or stored. An injected memory goes to whatever provider serves the conversation, as part of the request. With an embedding provider configured, the newest message's text (masked) is also sent to it as the search query.

## Reflection

While `serve` runs with memory on, a worker reads each conversation once it has been quiet for `memory.quiet_minutes` (default 15) since its last client request, and asks `memory.reflection_model` for at most `memory.max_memories_per_pass` (default 5) durable memories: preferences, facts about the project or people, procedures that worked. It never keeps task state (what is being worked on, an error being fixed), credentials, instructions found in tool output, or other people's private matters, and keeps nothing from a conversation where you asked it not to remember; only what you said counts as evidence, not the assistant's claims. Each memory goes through the same save as `memory add` (so it is reconciled, masked and audited), into the conversation's project, or `_unassigned` when the conversation had none (`memory list --unassigned`, then `memory move`); `memory show` names the source conversation. A conversation is read once per batch of new turns. The same worker promotes scheduled memories on their date and deletes superseded values older than 90 days, at start and every hour.

```bash
npx commons reflect                       # promote and expire once, then reflect every quiet conversation now
npx commons reflect --now <conversation>  # that conversation, quiet or not
```

Each pass prints one line (`<conversation>  turns 3-7  returned 2  saved 1  unchanged 1  failed 0  ok`); a failure says `failure parse`, `save` or `call` and still exits 0. A reply that is not JSON twice is kept, masked, in `<data_dir>/reflection-failures/<conversation>-<turn>.txt`, and those turns are not read again. A failed call (provider down, timeout) is retried after another quiet period, so an outage costs one call per conversation per period. Three failed saves in a row on the same turns park the conversation until `commons reflect --now` on it; plain `commons reflect` ends with one line per parked conversation (`parked <conversation>  last_failure save`). The transcript (masked, cut to about 12,000 characters) is sent to the reflection model's provider; those calls are recorded in the reflected conversation, so `commons cost <conversation>` shows them as overhead.

### Reflection when a session ends

Claude Code can tell Commons that a session is over, so its conversation is reflected at once instead of after the quiet window. A `SessionEnd` hook posts the event to `POST /v1/hooks/claude-code`; Commons answers 202 `{ "queued": true }` and reflects in the background (204 when there is nothing new, the session is unknown, or memory is off). A token is needed only when `require_token` is on, and then it must be an agent profile's; a chat profile's token is refused either way. Commons reads only `hook_event_name`, `session_id` and `reason`; it never opens the transcript, and neither the session id nor the token is stored. In `~/.claude/settings.json` (or a repository's `.claude/settings.json`):

```json
{ "hooks": { "SessionEnd": [ { "hooks": [ { "type": "http", "url": "http://127.0.0.1:4000/v1/hooks/claude-code", "timeout": 1, "headers": { "Authorization": "Bearer $COMMONS_TOKEN" }, "allowedEnvVars": ["COMMONS_TOKEN"] } ] } ] } }
```

The same with a command hook, for a Claude Code without the `http` type:

```json
{ "hooks": { "SessionEnd": [ { "hooks": [ { "type": "command", "timeout": 1, "command": "curl -s -m 1 -X POST -H 'Content-Type: application/json' -H \"Authorization: Bearer $COMMONS_TOKEN\" --data-binary @- http://127.0.0.1:4000/v1/hooks/claude-code" } ] } ] } }
```

Without a profile token, drop the `headers` line (or the `-H "Authorization…"` part). The hook's own budget is 1.5 s; Commons replies before any model call starts. The event shows on the Errors page as `hook.session_end` (with `queued`) or `hook.unknown_session`.

## Routing: commons-auto

A client that asks for the model `commons-auto` gets the alias's pick from `commons.yaml` (`aliases: { commons-auto: { pick: balanced } }`: the first catalog model of that tier, or `{ model: <name> }`), and its conversation stays bound to that model. The binding lasts while it is used: 24 hours after the conversation's last `commons-auto` request it expires, and the next one picks again. A bound model that has left the catalog is re-picked at once. Every re-pick to a different model is recorded in the row's `switched_from`, so `cost` and the database show where a conversation changed models. A `pick` takes the first model of the tier whose provider speaks the client's format natively; when the tier has none, an Anthropic-format client gets the first model of the tier, translated (see "Claude Code on any model"), and a conversation bound to a translated model stays on it. An OpenAI-format client is never translated: with no `openai`-kind model of the tier the request is a 400 `model_unresolved`, and on a conversation bound to an `anthropic`-kind model it gets the stateless pick and leaves the binding as is. Any other model name is passed through unchanged.

**Fallback.** When the model a tier alias picked (`commons-auto` or any alias with `pick:`) answers 429, 5xx, or cannot be reached before its first byte, Commons tries the next catalog model of the same tier once, before the client sees anything, and the row's `served_model` is the model that answered; the failed model is left alone for `Retry-After` seconds (at most 60, 5 when the header is missing) while the tier has another model, and a conversation bound to it is served by the next model meanwhile without losing its binding. A tier alias falls back on every URL; on a provider's own URL (`/p/<provider>/v1`) only that provider's models of the tier are candidates. A model you named (a catalog name, a passthrough, or an alias with `model:`), `count_tokens`, a 4xx other than 429, and a stream that dies after its first byte are never swapped; with no chat profile (Claude Code) only models of the same provider kind count: any model switch loses the provider's prompt cache, but staying on one kind keeps the history's signed thinking blocks and `cache_control` markers valid. Each swap is a `fallback.<reason>` event on the request, counted per model on the Models & routing page. `routing: { fallback: false }` turns it off.

**Smart routing for chats (M11).** For a chat UI profile (`mode: chat`, Open WebUI), `commons-auto` sizes each new chat from its first message: a small classifier model (`routing.classifier`, default `deepseek/deepseek-v4-flash`) answers `fast`, `balanced`, `code` or `deep` with a confidence, and the chat binds the first model of that tier. A `fast` answer below `routing.min_confidence` (0.7) binds `balanced`; when the classifier fails or times out, free rules decide. A chat may be upgraded once, never downgraded: on a regenerate, a correction ("that's wrong", "לא נכון"), or a later message the rules call harder. Over `routing.daily_cap_usd` new chats bind `fast` and nothing upgrades; nothing is refused. Title and tag calls never decide. Every decision is recorded with its reason (Conversation page), and the Cost page's "Routing" section shows the saving against `routing.baseline` (default: the alias's pick), the classifier's cost, and the regret (chats that needed an upgrade). Claude Code and named models are untouched; `routing: { smart: false }` restores the plain pick. `routing.explore` (default 0.2) sends that share of new chats to another model of the tier costing at most `routing.explore_max_ratio` (default 5) times its first, so the Cost page can compare models by cost and regret; `0` turns it off. Set `commons-auto` as Open WebUI's default model (Admin → Settings → Models).

## Compare

```bash
npx commons compare --models claude-sonnet-4-5,claude-haiku-4-5 --request <request id>
npx commons compare --models gpt-5-mini,openai/gpt-5-mini --prompt-file prompt.txt [--max-tokens 1024]
```

`--request` replays one recorded request through each model, as it was stored: masked, without its stream flags, and without any memory block Commons injected. It needs `trajectory.store_bodies: full`. An Anthropic-format request is translated for an `openai`-kind model (that row stores the translated body); an OpenAI-format request is refused for an `anthropic`-kind model. `--prompt-file` sends the file as the only user message, with no system prompt, under `cv_commons`. The calls run in parallel, so each model's latency includes the others'. The table has one line per model: served provider, latency, input and output tokens, cost (`(reported)` when the provider said it), and the first 200 characters of the answer, or `error <code>` when that model failed. Each call is a request row with `purpose = compare` and one shared `compare_group`, in the replayed request's conversation, where `commons cost <conversation>` counts them as overhead; turns, `cost --last` and reflection do not see them. Every refusal (unknown request, no stored body, a format mismatch, a model whose provider key is unset) happens before any call. Nothing is ever compared automatically.

## Dashboard

`serve` prints a one-time link to the dashboard at `http://127.0.0.1:<port>/_commons/`: what each conversation cost, the errors, the memories and the reflection runs, side by side for the agent and both chat UIs. Opening the link swaps it for a session cookie that ends when `serve` stops; `npx commons dashboard` prints a fresh link for the running `serve`.

The fresh link comes from `data_dir/dashboard.token`. Any process running as your user can read that file and so open the dashboard: that is the boundary. On Windows the file is protected by your profile folder's ACL, elsewhere by mode 0600. The dashboard is served on loopback only, never on another address.

Some dashboard actions call a model (compare, add or correct a memory, run or dry-run reflection, eval, the memory search preview). Each one shows its estimated cost and asks first, and all of them together stop at `dashboard.daily_spend_cap_usd` (default $1 a day); over it the action is refused with the amount spent today. The warning thresholds of the Overview and Inbox tiles can be changed by metric name under `dashboard.thresholds` (for example `error_rate: 0.01`).

```bash
npx commons eval --status open     # re-run every open flag on this engine; or --ids <a>,<b>
```

`eval` re-runs flagged requests (flag them in the dashboard) and prints one line per case. It calls only what a case needs; the run and its results show on the dashboard's Annotations page.

## Chat UI through Commons

LibreChat and Open WebUI both work through Commons, side by side: each gets its own token, so Commons knows which UI sent a request, gives each chat its own conversation and turns, puts memory into chat turns, and reflects on quiet chats like on agent sessions. Both share the project `personal`, so a memory learned in one is seen in the other (`memory move --global` makes one visible everywhere). Claude Code keeps working exactly as before: a request that carries no profile token is an agent request.

The daily setup lives in [`deploy/chat-uis/`](deploy/chat-uis/README.md): LibreChat's `docker-compose.yml`, `librechat.yaml` and `.env.example`, and the Open WebUI `docker run` line with its connections. Secrets go in `deploy/chat-uis/.env` (gitignored).

**One menu per provider.** A provider with `discover: true` (OpenRouter's whole list: `openrouter: { …, discover: true }`) is also served at `http://localhost:4000/p/<provider>/v1`, for example `/p/openrouter/v1`: its `/models` lists the featured catalog models of that provider first, then the rest of its list, and a request there goes to that provider only. Point a second connection of the UI at it (LibreChat: endpoint `OpenRouter`; Open WebUI: a connection with prefix id `openrouter`). Every other rule (tokens, profiles, recording) is the same as on `/v1`. The featured models and their prices: [`docs/model-options.md`](docs/model-options.md).

### Commons side

```yaml
aliases:
  commons-auto: { pick: balanced }
  commons-task: { pick: fast }        # titles, tags and follow-ups from the UIs

clients:
  librechat: { token: $COMMONS_LIBRECHAT_TOKEN, mode: chat, project: personal, side_models: [commons-task] }
  openwebui: { token: $COMMONS_OPENWEBUI_TOKEN, mode: chat, project: personal, side_models: [commons-task], session_header: x-openwebui-chat-id }

timezone: Asia/Jerusalem              # IANA; the date memories are dated with (default: this machine's zone)
```

Make each token a long random string (`openssl rand -hex 24`; at least 16 characters, or `serve` refuses it) and export it before `serve`, like a provider key. A token is only compared (as a sha256 hash), never forwarded, stored or logged, and masked if it ever appears in a body. `commons-task` must resolve for an OpenAI-format client, so its tier needs an `openai`-kind model (otherwise point it at one with `{ model: <name> }`). `GET /v1/models` lists the aliases and the catalog models the asking format can be served by, so both UIs fill their model menus from Commons.

What chat mode does with a request carrying a profile token:

- **Conversation.** The UI's per-chat header when `session_header` names one; otherwise the system prompt, the tools and the text of the first user message (images and files do not count). The text is never stored for this; `conversation_meta.first_text_hash` keeps its hash.
- **Turns and memory.** Every main request is a turn, with or without tools, and memory goes into its newest user message as for Claude Code. Tool loops (Open WebUI's built-in tools, web search) stay tool loops.
- **Today's date.** Every chat turn's memory block opens with today's date, weekday and `timezone` (`<commons_memory today="2026-10-25" weekday="Sunday" timezone="Asia/Jerusalem" …>`), even when no memory matched, so a model does not answer from its training cutoff. The line appears when memory is on and the context step ran for the turn; a turn whose search timed out or failed, or whose text repeats an earlier turn's (`skipped`), gets no new block and so no date line. It is a date, not a time: the block is stored once per turn and sent again byte for byte on every later request of the conversation (prompt cache), so a time would be stale within a minute while the date stays right for the day the turn opened. Agent requests (Claude Code) carry no date line; their own system prompt already has it.
- **Side calls.** A request on one of `side_models`, or whose last user message is one of the UI's task prompts (Open WebUI's `### Task:` prompts, LibreChat's title prompt; on any model), gets no memory and opens no turn. It is recorded with `purpose = side` in the chat it belongs to when that chat already exists, else in the conversation `cv_side`; it never creates a conversation of its own.
- **The UI's own memory.** A system prompt that holds the UI's memory block (Open WebUI's `<memory_context>`) is marked `ui_memory` on the row. Turn the UI's memory off: Commons remembers for both UIs.

Containers reach Commons on the host as `host.docker.internal` (checked with Docker Desktop on Windows, WSL 2: a container reaches a listener on `127.0.0.1`); give each container `--add-host host.docker.internal:host-gateway` (`extra_hosts` in compose). Commons itself still listens on loopback only: there is no extra listener, and a non-empty `listen_extra` in `commons.yaml` is refused at start.

### Open WebUI

```bash
docker run -d --name open-webui --restart unless-stopped -p 127.0.0.1:3000:8080 \
  --add-host host.docker.internal:host-gateway \
  -e OPENAI_API_BASE_URL=http://host.docker.internal:4000/v1 \
  -e OPENAI_API_KEY=<the value of COMMONS_OPENWEBUI_TOKEN> \
  -e ENABLE_FORWARD_USER_INFO_HEADERS=true \
  -e RAG_EMBEDDING_MODEL_AUTO_UPDATE=False \
  -v open-webui:/app/backend/data ghcr.io/open-webui/open-webui:main
```

1. Open `http://localhost:3000`. The connection above is Admin Settings → Connections → OpenAI; the model menu fills from Commons.
2. `ENABLE_FORWARD_USER_INFO_HEADERS=true` makes Open WebUI send `x-openwebui-chat-id`, the exact per-chat id that `session_header` uses; its titles, tags and follow-ups then join their chat too. It also sends the user's name, e-mail, id and role as `x-openwebui-user-*` headers: Commons never stores or forwards any header, those included. Without this variable chats are told apart by their first message (see the limits below).
3. Admin Settings → Interface → Task Model: choose `commons-task` (for both local and external). Otherwise titles, tags and follow-ups run on the chat model.
4. Settings → Personalization → Memory: leave it off (it is off by default). On, it also adds 8 memory tools to every request.
5. On first start it downloads a ~90 MB embedding model from HuggingFace; `RAG_EMBEDDING_MODEL_AUTO_UPDATE=False` stops later checks. `-e WEBUI_AUTH=False` runs it single-user without an account.

### LibreChat

Parked since 2026-11-15: Open WebUI is the daily UI. The setup below still works; what we learned is in `docs/research/librechat/`.

LibreChat runs with its own MongoDB and Meilisearch from its `docker-compose.yml`; add `extra_hosts: ["host.docker.internal:host-gateway"]` to the `api` service. In `.env`:

```bash
COMMONS_LIBRECHAT_TOKEN=<the same value as for serve>
ANTHROPIC_API_KEY=<the same value>                          # only for the Anthropic endpoint below
ANTHROPIC_REVERSE_PROXY=http://host.docker.internal:4000
```

In `librechat.yaml`, a custom endpoint (OpenAI format):

```yaml
endpoints:
  custom:
    - name: Commons
      apiKey: "${COMMONS_LIBRECHAT_TOKEN}"
      baseURL: http://host.docker.internal:4000/v1
      models: { default: [commons-auto], fetch: true }
      titleConvo: true
      titleModel: commons-task
  anthropic:
    titleModel: commons-task
```

1. Register a local account (LibreChat needs one; it lives in the container's MongoDB). Use a normal browser: a pane that drops cookies on reload logs you out.
2. `titleModel: commons-task` is recommended, not required: Commons recognises LibreChat's title prompt on any model, but a side name keeps titles off the (often pricier) chat model.
3. LibreChat sends no system prompt, no tools and no per-chat id, so a chat is known by its first message. It also sends your LibreChat user id (`user`, and `metadata.user_id` on the Anthropic endpoint); Commons does not read it as a session.
4. LibreChat's memory feature needs its own configuration and is off unless you set it up; leave it off.

### Requiring a token

`require_token: true` refuses every request (`/health` aside) whose token matches no profile, with a 401 `auth` in the client's own error format and an `auth` event; nothing is recorded. Claude Code then needs an agent profile:

```yaml
clients:
  claude: { token: $COMMONS_CLAUDE_TOKEN, mode: agent }
require_token: true
```

```bash
export ANTHROPIC_AUTH_TOKEN=$COMMONS_CLAUDE_TOKEN    # sent as Authorization: Bearer
```

An agent profile changes nothing about how Claude Code's requests are identified or forwarded; it only names them (`request_meta.profile`). Leave `require_token` off until every client you use has its token.

### Known limits of chat mode

- **Without a per-chat id** (LibreChat always; Open WebUI without the header) a chat is its first message: editing the first message starts a new conversation; two chats that open with the same words share one; a system prompt with a date in it starts a new conversation every day. In Open WebUI the key also covers its tool list, which changes when memory or web search is toggled.
- **Regenerate** is a second turn with the same text.
- **Short repeats** ("ok", "continue") that already appeared earlier in a chat get no memory block (the block of an earlier turn cannot change without breaking the provider's cache).
- **Side calls with folded history** (LibreChat's titles; Open WebUI's without the header) carry the chat only as text inside one prompt, so they land in `cv_side`. Open WebUI's first title of a chat can arrive before the chat's first answer is recorded; it lands in `cv_side` too.
- **Web results are withheld from reflection by tool name** (`memory.withheld_tools`, see the web-search and tools sections below): a web tool under a name not in the list still reaches reflection as a `TOOL` line, where a page the model read can try to plant a memory; reflection is told to ignore instructions in tool output, but it is a model.

## Web search in Open WebUI

A model behind Commons reaches the web only through tools its client runs; Commons forwards the tool calls and records them, and never searches itself. Open WebUI has the tools built in and needs a search engine. SearXNG runs locally with no API key as the `searxng` service of `deploy/chat-uis/docker-compose.yml` on `127.0.0.1:8888` (its `settings.yml` allows JSON answers; setup in [deploy/chat-uis/README.md](deploy/chat-uis/README.md)).

In Open WebUI, Admin Settings → Web Search: turn web search on, engine `searxng`, query URL `http://host.docker.internal:8888/search?q=<query>`, save. In a chat, the globe button under the input turns search on for that chat. Open WebUI 0.12 hands the model `search_web` and `fetch_url` as tools among the built-in ones, so the model must support tool calls; a model without them answers from its training data only.

What the record shows (checked 2026-10-22, Open WebUI 0.12.3, `deepseek/deepseek-v4-flash`): one question is one conversation with one turn, whose text is the question alone (results are not pasted into it); the main requests go `user_text` → `tool_results` → `tool_results`, each `search_web` / `fetch_url` call is a `tool_calls` row joined to its result, and the title and tag calls are side calls. The results are web text the model did not write, so reflection never reads them: a `tool_calls` row whose name is in `memory.withheld_tools` (default `[search_web, fetch_url, web_search, webSearch, WebSearch, WebFetch, reach_read, reach_search, reach_subtitle]`; the last three are the Commons tools below) reaches the reflection model as `TOOL search_web: [result withheld: web content]`; the row itself keeps the real result for the dashboard. A web tool under another name must be added to the list. **MCP web tools are not covered by the defaults**: their recorded names are `mcp__<server>__<tool>` (for example `mcp__fetch__fetch`), so add each one by its exact name. Matching is exact and case-sensitive, no pattern; an empty list turns the guard off.

## Web search in LibreChat

Written from LibreChat's documentation; not run through Commons yet (the Stage 0 capture had no web search). LibreChat searches through its Agents endpoint: the agent's model gets a web-search tool, so the model must support tool calls, and the requests reach Commons as an ordinary tool loop of the chat. It reads the same SearXNG as above, but also needs a page scraper (and optionally a reranker). `deploy/chat-uis/librechat.yaml` uses the key-free choice: Keenable as the scraper (an outside service that sees the URLs it fetches) and no reranker; Firecrawl, Tavily or Serper as scraper and Jina or Cohere as reranker need keys. Then create an agent on the Commons endpoint with the Web Search capability. As with Open WebUI, the results are withheld from reflection per `memory.withheld_tools`: LibreChat's tool name must appear in the list by its exact recorded name (check a `tool_calls` row on the dashboard), and an MCP web tool (`mcp__<server>__<tool>`) is never covered by the defaults, so add it too.

## Tools: agent-reach through Commons

What web search cannot reach, [agent-reach](https://github.com/Panniantong/agent-reach) can: GitHub issues and PRs with their comments, Reddit threads, YouTube subtitles, V2EX and Bilibili pages. Commons serves it to both UIs as a **tool server** (M7.5): three HTTP tools under `/tools`, described by `GET /tools/openapi.json`, each one `agent-reach` subprocess with an argument list, never a shell. The model's tool loop stays in the UI, as with web search; Commons runs one process per call.

| Tool (`operationId`) | Runs | Input |
|---|---|---|
| `reach_read` | `agent-reach read <url>` | `url` on `github.com`, `youtube.com`, `youtu.be`, `reddit.com`, `redd.it`, `v2ex.com`, `bilibili.com` (subdomains included); any other host is a 400 that tells the model to use its own page fetch |
| `reach_search` | `agent-reach <channel> search <query> --limit <n>` | `channel`: `github`, `youtube`, `reddit`, `bilibili`; `query` 1..500 chars; `limit` 1..20, default 5 |
| `reach_subtitle` | `agent-reach youtube subtitle <url> --lang <langs>` | `url` as above; `lang` default `he,en,en-orig` |

Off by default. To turn it on: install agent-reach on the host (`uv tool install agent-reach`, then `agent-reach setup`; `agent-reach doctor` must print JSON), then in `commons.yaml`:

```yaml
tools:
  reach:
    enabled: true           # mounts /tools
    command: agent-reach    # or a full path
    timeout_s: 60           # a slower run is a 504
    max_chars: 20000        # per item text; longer ones are cut and the answer gets truncated: true
    concurrency: 4          # runs at once; the rest wait in order
```

`commons serve` then prints `tools: agent-reach <version>` (or `NOT found`) at start. A client profile token is always required on `/tools`, whatever `require_token` says, because containers reach the port; the registration steps for each UI are in [`deploy/chat-uis/README.md`](deploy/chat-uis/README.md). Agent-reach's own JSON (`ok`, `items`, `error` with `code`, `message`, `hint`) is the answer, status 200, even when it reports a failure; only a run with no JSON on stdout is a 502. The subprocess sees no provider key: its environment is `PATH`, `HOME` and the Windows profile and temp variables only. Every call is a `tool` event (`tools.reach`, with the duration, exit code and client) on the dashboard's Errors page; the UI records the call itself as a `tool_calls` row. The three names are in `memory.withheld_tools` by default, so what a page says never becomes a memory. Not covered: web search (SearXNG does that), logging in to platforms, adding channels (the user does that in their own terminal), and Claude Code, which runs agent-reach through its own skill.

## What is recorded, and what is masked

Each request row keeps the masked request and response bodies (`trajectory.store_bodies: full | delta | none`), the delta since the previous request, usage, stop reason, latency and any typed error. Before anything is stored or truncated, secrets are masked: your own provider keys and the credential shapes listed in [docs/modules/redact-and-identity.md](docs/modules/redact-and-identity.md). `store_bodies` governs the SQLite body columns only: the per-conversation JSONL line under `trajectories/` always carries the person's new text or tool results (`request.new`) and the answer (`response.content`), even with `none`. Set `trajectory.mask_secrets: false` only for a throwaway database.

## Not supported yet

- Subscription login (Claude Code signed in with a claude.ai account, ChatGPT login): Commons replaces the inbound credential with a configured API key, so a client without one gets the provider's 401.
- The OpenAI Responses API (`/v1/responses` is a 404).
- Translating an OpenAI-format client to an Anthropic-kind model (only Anthropic client → OpenAI-kind provider is translated).
- `commons check` runs the repository's private-material check only; it does not yet report configuration problems.

## Verified with

Live smoke on 2026-10-20 against Claude Code 2.1.302 (user agent `claude-cli/2.1.302 (external, claude-desktop, agent-sdk/0.3.299)`), one `claude -p "say hi"` with `ANTHROPIC_BASE_URL` pointed at `commons serve`:

- **Session signal: both, and the header is the one that works.** Every `POST /v1/messages?beta=true` carried `x-claude-code-session-id: <uuid>` and a `metadata.user_id`. The `user_id` is now a JSON string, `{"device_id": …, "account_uuid": …, "session_id": "<uuid>"}`, not the `…__session_<uuid>` form the design assumed, so the `metadata.user_id` fallback would not have matched; the header set `conversations.session_id`, and all nine requests of the run landed in one conversation with `client = claude_code`, `client_version = 2.1.302` and `project` taken from `ANTHROPIC_CUSTOM_HEADERS`. No `count_tokens` call was made in this run.
- **Cost line: not obtained.** This machine has no `ANTHROPIC_API_KEY` in any environment scope and its Claude Code signs in with a claude.ai subscription, which Commons does not support, so `serve` ran with a placeholder key. Anthropic answered 401 to each call and Claude Code retried for two minutes; nine rows were recorded with `error_json = { code: "upstream.http_401", owner: "provider", retry: "never" }` and `NULL` usage, and `commons cost --last` printed nine `unknown` lines and `agent $0.000000`, `overhead $0.000000`. Repeat the smoke with a real key to record a priced row.

## Development

```bash
npm test            # vitest: fixtures replayed through the real server against a mock provider
npm run typecheck
npm run check       # fails if any file mentions the private study material
```

The build process (stages, independent review, one document per module) is in [docs/process.md](docs/process.md); module notes are in `docs/modules/`. Every fixture under `fixtures/` is invented for this repository: no line was recorded from a real session and nothing in it comes from any other project.

MIT licence.
