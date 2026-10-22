# Commons

Commons is a local gateway between a coding agent (Claude Code, or any client that speaks the OpenAI chat format) and the model providers, using your own API keys. It forwards every request unchanged and records each call as a trajectory in SQLite and JSONL: turns, tool calls joined to their results, token usage and cost. On top of these records it keeps memories across conversations: ones you add with `commons memory`, and ones a reflection worker draws from quiet conversations. Routing comes in a later milestone (M4).

## Install

Node 22.18 or newer (the first release that runs TypeScript without a flag). No build step: Node runs the TypeScript sources directly.

```bash
npm install
```

## Set up

```bash
npx commons init
```

Export your provider key first (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `OPENROUTER_API_KEY`): `init` writes `commons.yaml` in the current directory from the example configuration, comments out every provider whose key is not in your environment, and refuses to overwrite an existing file; the local Ollama entry is always on. Keys are referenced as `$NAME` and read from the environment at start; they never land in the SQLite file. `serve` needs the key, `cost` does not. The model names in the generated file are examples: the first `commons cost` prints the exact model ids your agent used, so you can add them to the `models` list with their prices in USD per million tokens and a `tier` for each one (Commons never guesses it from the name). `commons.example.yaml` shows every option.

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

The table has one line per request with its usage and cost, then two totals: `agent` (the client's own calls) and `overhead` (calls Commons makes for itself; reflection's calls are recorded in the conversation they read, while the per-request search embedding and the judge and embedding calls of `memory add` and of promotion are recorded in their own conversation, so `npx commons cost cv_commons` shows them). A `cache hit` line follows: the share of the agent's prompt tokens read from the provider's cache, the first number to check when a conversation costs more than it should. A cost the provider reported wins over the computed one. A model without a catalog price, or a request whose usage the provider did not report, prints `unknown` and is left out of the totals; the override flags price every request at the given rates regardless of model. `cost` reads the SQLite file directly, so it works while `serve` is running, and it does not need the provider keys in the environment.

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

With memory on and `memory.embedding` set, the query embedding on the request path gets 200 ms of the 300 ms context budget. A slower embedder (a remote one, often) misses it: the search falls back to keywords, the miss is logged `commons.embed_failed` and recorded as an error row under `cv_commons`. Use a local embedder (Ollama) for vector search on every request.

## Memory

Commons keeps short memories (`fact`, `preference`, `procedure`, `contact`), each with a title, a value and the date it holds from. A memory belongs to one project or is global. The project comes from the `x-commons-project` header (see above): a conversation in project P sees P's memories plus the global ones; a conversation with no project sees global ones only.

When a request opens a turn, up to `memory.inject_limit` (default 5) memories matching the newest person text go into that user message as a data block, never into `system`. The block is stored and put back byte for byte on every later request of the conversation, so the provider's prompt cache still hits. The search is bounded at 300 ms and fails open; the `x-commons-context` response header says what happened (`memory=2; status=ok`). Set `memory.enabled: false` to turn it off; it is off by default when the catalog has no `fast`-tier model and no `memory.judge_model`.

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

Memory text is masked like everything else, before it is embedded or stored. An injected memory goes to whatever provider serves the conversation, as part of the request. With an embedding provider configured, the newest message's text (masked) is also sent to it as the search query.

## Reflection

While `serve` runs with memory on, a worker reads each conversation once it has been quiet for `memory.quiet_minutes` (default 15) since its last client request, and asks `memory.reflection_model` for at most `memory.max_memories_per_pass` (default 5) durable memories: preferences, facts about the project or people, procedures that worked. It never keeps task state (what is being worked on, an error being fixed), credentials, instructions found in tool output, or other people's private matters, and keeps nothing from a conversation where you asked it not to remember; only what you said counts as evidence, not the assistant's claims. Each memory goes through the same save as `memory add` (so it is reconciled, masked and audited), into the conversation's project, or `_unassigned` when the conversation had none (`memory list --unassigned`, then `memory move`); `memory show` names the source conversation. A conversation is read once per batch of new turns. The same worker promotes scheduled memories on their date and deletes superseded values older than 90 days, at start and every hour.

```bash
npx commons reflect                       # promote and expire once, then reflect every quiet conversation now
npx commons reflect --now <conversation>  # that conversation, quiet or not
```

Each pass prints one line (`<conversation>  turns 3-7  returned 2  saved 1  unchanged 1  failed 0  ok`); a failure says `failure parse`, `save` or `call` and still exits 0. A reply that is not JSON twice is kept, masked, in `<data_dir>/reflection-failures/<conversation>-<turn>.txt`, and those turns are not read again. A failed call (provider down, timeout) is retried after another quiet period, so an outage costs one call per conversation per period. Three failed saves in a row on the same turns park the conversation until `commons reflect --now` on it; plain `commons reflect` ends with one line per parked conversation (`parked <conversation>  last_failure save`). The transcript (masked, cut to about 12,000 characters) is sent to the reflection model's provider; those calls are recorded in the reflected conversation, so `commons cost <conversation>` shows them as overhead.

## Routing: commons-auto

A client that asks for the model `commons-auto` gets the alias's pick from `commons.yaml` (`aliases: { commons-auto: { pick: balanced } }`: the first catalog model of that tier, or `{ model: <name> }`), and its conversation stays bound to that model. The binding lasts while it is used: 24 hours after the conversation's last `commons-auto` request it expires, and the next one picks again. A bound model that has left the catalog is re-picked at once. Every re-pick to a different model is recorded in the row's `switched_from`, so `cost` and the database show where a conversation changed models. A `pick` takes the first model of the tier whose provider speaks the client's format natively; when the tier has none, an Anthropic-format client gets the first model of the tier, translated (see "Claude Code on any model"), and a conversation bound to a translated model stays on it. An OpenAI-format client is never translated: with no `openai`-kind model of the tier the request is a 400 `model_unresolved`, and on a conversation bound to an `anthropic`-kind model it gets the stateless pick and leaves the binding as is. Any other model name is passed through unchanged.

## Compare

```bash
npx commons compare --models claude-sonnet-4-5,claude-haiku-4-5 --request <request id>
npx commons compare --models gpt-5-mini,openai/gpt-5-mini --prompt-file prompt.txt [--max-tokens 1024]
```

`--request` replays one recorded request through each model, as it was stored: masked, without its stream flags, and without any memory block Commons injected. It needs `trajectory.store_bodies: full`. An Anthropic-format request is translated for an `openai`-kind model (that row stores the translated body); an OpenAI-format request is refused for an `anthropic`-kind model. `--prompt-file` sends the file as the only user message, with no system prompt, under `cv_commons`. The calls run in parallel, so each model's latency includes the others'. The table has one line per model: served provider, latency, input and output tokens, cost (`(reported)` when the provider said it), and the first 200 characters of the answer, or `error <code>` when that model failed. Each call is a request row with `purpose = compare` and one shared `compare_group`, in the replayed request's conversation, where `commons cost <conversation>` counts them as overhead; turns, `cost --last` and reflection do not see them. Every refusal (unknown request, no stored body, a format mismatch, a model whose provider key is unset) happens before any call. Nothing is ever compared automatically.

## Web search in Open WebUI

A model behind Commons reaches the web only through tools its client runs; Commons forwards the tool calls and records them, and never searches itself. Open WebUI has the tools built in and needs a search engine. SearXNG runs locally with no API key. Its `settings.yml` must allow JSON answers:

```yaml
use_default_settings: true
server:
  secret_key: "<openssl rand -hex 32>"
  limiter: false
search:
  formats: [html, json]
```

```bash
docker run -d --name searxng --restart unless-stopped -p 127.0.0.1:8888:8080 -v <folder with settings.yml>:/etc/searxng searxng/searxng
```

In Open WebUI, Admin Settings → Web Search: turn web search on, engine `searxng`, query URL `http://host.docker.internal:8888/search?q=<query>`, save. In a chat, the globe button under the input turns search on for that chat. Open WebUI 0.12 hands the model `search_web` and `fetch_url` as tools among the built-in ones, so the model must support tool calls; a model without them answers from its training data only.

What the record shows (checked 2026-10-22, Open WebUI 0.12.3, `deepseek/deepseek-v4-flash`): one question is one conversation with one turn, whose text is the question alone (results are not pasted into it); the main requests go `user_text` → `tool_results` → `tool_results`, each `search_web` / `fetch_url` call is a `tool_calls` row joined to its result, and the title and tag calls are side calls. The results are web text the model did not write: they reach reflection as `TOOL` lines, so a page can try to plant a memory through them.

## What is recorded, and what is masked

Each request row keeps the masked request and response bodies (`trajectory.store_bodies: full | delta | none`), the delta since the previous request, usage, stop reason, latency and any typed error. Before anything is stored or truncated, secrets are masked: your own provider keys and the credential shapes listed in [docs/modules/redact-and-identity.md](docs/modules/redact-and-identity.md). Set `trajectory.mask_secrets: false` only for a throwaway database.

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
