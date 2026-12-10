<h1 align="center">Commons</h1>

<p align="center">
  <b>A local LLM gateway on your own keys.</b><br>
  It records every call, remembers across conversations, routes between models and shows what it all costs.
</p>

<p align="center">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A5%2022.18-3c873a">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-no%20build%20step-3178c6">
  <img alt="Dependencies" src="https://img.shields.io/badge/runtime%20deps-2-blue">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-lightgrey">
</p>

Commons runs on your machine, between your chat UIs and agents and the model providers you pay. Every request passes through one place, so Commons can record it, price it, add what it remembers, choose the model and fall back when a provider fails. Your keys and your data stay on your machine; nothing leaves it except the calls to the providers you configured.

## How it fits together

```mermaid
flowchart LR
  subgraph clients[Clients]
    direction TB
    OW[Open WebUI<br/>daily chat UI]
    LC[LibreChat<br/>first chat UI]
    AG[Claude Code · curl · promptfoo<br/>agents and API clients]
  end

  subgraph commons[Commons · localhost:4000]
    direction TB
    S1[1 · Who is calling<br/>client token, conversation, project]
    S2[2 · Spend guard<br/>daily warning and hard cap]
    S3[3 · Route<br/>alias, tier, classifier or Jev]
    S4[4 · Memory<br/>relevant memories into the newest message]
    S5[5 · Forward<br/>translate if needed, fall back on failure]
    S6[6 · Record<br/>masked, priced]
    S1 --> S2 --> S3 --> S4 --> S5 --> S6
  end

  subgraph providers[Providers · your keys]
    direction TB
    PA[Anthropic API]
    PR[OpenRouter]
    PO[OpenAI]
    PL[Ollama · local]
  end

  DB[(SQLite + JSONL)]
  RW[Reflection worker]
  DASH[Dashboard · CLI]
  TOOLS["/tools<br/>web read · search · subtitles"]

  OW --> S1
  LC --> S1
  AG --> S1
  S5 --> PA & PR & PO & PL
  S6 --> DB
  DB --> RW -- new memories --> S4
  DB --> DASH
  OW -.-> TOOLS
```

Each client gets its own token, so Commons knows who sent a request. A chat UI (`mode: chat`) gets per-chat conversations, turns and memory; an agent (`mode: agent`) is passed through byte for byte apart from the model choice and the memory block. When a conversation goes quiet, the reflection worker reads it and saves what is worth remembering. The full request path is in [`docs/architecture.md`](docs/architecture.md).

## What it does

| | |
|---|---|
| **Record** | Every request and response in SQLite, plus one JSONL file per conversation: turns, tool calls joined to their results, tokens, cost, latency and typed errors. Secrets are masked before anything is stored. |
| **Cost** | Per-request pricing from your catalog or the provider's reported cost, cache hits counted, a daily spend warning and a hard cap. Commons's own calls (classifier, judge, embeddings) are priced apart, as overhead. |
| **Memory** | Project-scoped memories, added by hand or drawn from finished conversations by the reflection worker. Injected into the newest user message, never into `system`, so the provider's prompt cache survives. Hybrid vector and keyword search; a judge reconciles conflicts, and a memory is superseded, never overwritten. |
| **Routing** | `commons-auto` binds a conversation to one model by tier. For chats, a small classifier sizes the first message, allows one upgrade later and reports the saving. If a model answers 429 or 5xx, or cannot be reached, the next model of its tier answers before the client sees anything. An optional Jev router decides first messages and checks every turn. |
| **Any model** | Claude Code on any OpenAI-compatible model (OpenRouter, DeepSeek, Ollama) through Anthropic ↔ OpenAI translation, streaming and tool use included. A provider's whole model list can be discovered and served at `/p/<provider>/v1`. |
| **Dashboard** | `/_commons/`: Overview, Inbox, Conversations, Memories, Reflection, Models, Cost, Routing, Errors, Tools, Compare, Annotations and Settings. |
| **Evaluation** | `compare` runs one prompt or recorded request on several models; `eval` re-runs flagged requests and the benchmark set; `baseline` and `baseline diff` snapshot the engine's metrics and compare two snapshots; `judge` re-grades routing outcomes; `eval-retrieval` scores memory search. promptfoo suites run through the gateway. |
| **Tool server** | `/tools`, an OpenAPI tool server: web read, search and subtitles for any client. Off until enabled. |

## Clients

| Client | API | Setup |
|---|---|---|
| **Open WebUI** | OpenAI | The daily chat UI. A ready Docker setup with SearXNG web search, page extraction and voice: [`deploy/chat-uis/`](deploy/chat-uis/README.md) |
| **LibreChat** | OpenAI | The first chat UI. Its config is kept in the same folder and works side by side with Open WebUI |
| **Claude Code** | Anthropic | `ANTHROPIC_BASE_URL=http://localhost:4000`. Needs an API key login, not a claude.ai subscription |
| **Any other client** | Anthropic or OpenAI | `http://localhost:4000` or `http://localhost:4000/v1` |

Both chat UIs share the project `personal`, so a memory learned in one is seen in the other.

## Quick start

Requires Node ≥ 22.18, which runs TypeScript directly: there is no build step.

```bash
git clone https://github.com/eyalshub/Foundry.git commons && cd commons
npm install

export OPENROUTER_API_KEY=...    # or ANTHROPIC_API_KEY / OPENAI_API_KEY
npx commons init                 # writes commons.yaml from the example; never overwrites
npx commons serve                # http://localhost:4000, loopback only
```

`serve` stops before opening the port if a referenced key is missing, names the variable, and prints the base URLs to set in your clients. Then:

```bash
npx commons cost --last          # what the last conversation cost, request by request
npx commons dashboard            # a fresh one-time link to the dashboard
```

## Configuration

One file, `commons.yaml`, written by `init`. [`commons.example.yaml`](commons.example.yaml) documents every option. Keys are referenced as `$NAME` and read from the environment: they never reach the database, the logs or the dashboard. Each model has a provider, a price in USD per million tokens and a tier (`fast`, `balanced`, `code`, `deep`); Commons never guesses a tier from a name.

```yaml
providers:
  openrouter: { kind: openai, url: https://openrouter.ai/api/v1, key: $OPENROUTER_API_KEY, discover: true }
models:
  - { name: deepseek/deepseek-v4-flash, provider: openrouter, tier: fast }
aliases:
  commons-auto: { pick: balanced }
spend:
  warn_usd: 1
  hard_usd: 3
```

## Command line

| Command | What it does |
|---|---|
| `commons init` · `serve` · `dashboard` | Write the config, run the gateway, print a dashboard link |
| `commons cost [--last \| <conversation>]` | Usage and cost per request, with `agent` and `overhead` totals |
| `commons memory …` | List, show, search, add, delete, restore and move memories |
| `commons reflect` | Reflect quiet conversations into memories now |
| `commons compare --models a,b …` | One prompt or recorded request on several models, side by side |
| `commons eval` | Re-run flagged requests, or the benchmark set with `--label benchmark` |
| `commons baseline` · `baseline diff` | Snapshot the engine's metrics over a range; compare two snapshots |
| `commons benchmark suggest` | Rank recorded requests as benchmark candidates |
| `commons judge` | Re-grade a sample of routing outcomes with a strong model |
| `commons eval-retrieval` | Score memory search against a fixed set |
| `commons check` | Scan the repository for private material |

`npx commons` with no arguments prints the full usage.

## Security and privacy

- **Loopback only.** The gateway and the dashboard never listen on another address. The dashboard opens with a one-time token and pins the Host header.
- **Your credential stays at the edge.** Whatever key a client sends is dropped and replaced with the configured provider key; it is never forwarded, stored or logged.
- **Masked before stored.** Request and response bodies are masked (configured keys first, then pattern rules) before they reach the database or the JSONL files.
- **Bounded own spending.** Each dashboard action that calls a model shows its estimate and asks first; together they stop at `dashboard.daily_spend_cap_usd`.
- **Web text stays out of memory.** Results of web tools are withheld from reflection, so a fetched page cannot write itself into memory.

## Guarantees

- **Never pricier than a plain passthrough.** Nothing is injected into `system`, and a replayed conversation keeps the same cache-read share (`test/replay.test.ts`).
- **Never slower without bound.** Every step on the request path has a time budget and fails open.
- **Unknown stays unknown.** Missing usage is `NULL`; a request that cannot be priced has unknown cost, never $0.
- **No silent loss.** A failed reflection counts as a failure, never as "nothing to remember".

## Repository layout

```
src/              the gateway: server, routing, forwarding, catalog, recording, cost, CLI
  memory/         store, search, reflection worker, judge
  translate/      Anthropic ↔ OpenAI requests and streams
  dashboard/      metrics and the dashboard API
  tools/          the /tools server and Open WebUI tools
  guardrails/     refusal detection (in progress)
ui/               the dashboard (Preact + htm, vendored, no build)
deploy/chat-uis/  Open WebUI, LibreChat and SearXNG setup
deploy/agents/    outside agents run beside Commons (OpenClaw)
evals/promptfoo/  model-selection suites run through the gateway
test/ fixtures/   vitest suites and invented recorded traffic
docs/             architecture, one page per module, how it is built
```

## Documentation

| | |
|---|---|
| [Architecture](docs/architecture.md) | How the system fits together, the request path step by step |
| [Modules](docs/modules/) | One page per module: exports, decisions, tests, known limits |
| [How it is built](docs/development.md) | Spec, plan, staged build, independent review, module page |
| [Roadmap](ROADMAP.md) | What is done, closing, in progress and next |
| [Chat UIs](deploy/chat-uis/README.md) | The Open WebUI and LibreChat setup |

## Development

```bash
npm test            # fixtures replayed through the real server against a mock provider
npm run typecheck
npm run check       # fails if any file mentions private material
```

All three pass before every commit. 1,066 tests in 55 files; none calls the network or a paid API, and every fixture is invented for this repository. Runtime dependencies: `zod` and `yaml`.

## Limits

- No claude.ai subscription login: Commons replaces the client's credential with a configured API key.
- No OpenAI Responses API (`/v1/responses`).
- Translation runs one way: an Anthropic-format client can use an OpenAI-format model, not the reverse.

## License

[MIT](LICENSE)
