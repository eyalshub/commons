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

Commons runs on your machine, between your AI clients (Claude Code, Open WebUI, anything that speaks the Anthropic or OpenAI API) and the model providers you pay. Your keys and your data stay on your machine: nothing goes anywhere except to the providers you configured.

```mermaid
flowchart TB
  subgraph clients[Your clients]
    CC[Claude Code<br/>Anthropic API]
    OW[Open WebUI<br/>OpenAI API]
    OT[curl · promptfoo · scripts]
  end

  subgraph commons[Commons · localhost:4000]
    direction TB
    S1[1 · Identify client and conversation] --> S2[2 · Spend guard]
    S2 --> S3[3 · Route: alias, tier, classifier or Jev]
    S3 --> S4[4 · Add memories to the newest user message]
    S4 --> S5[5 · Forward, translate Anthropic ⇄ OpenAI, fall back on failure]
    S5 --> S6[6 · Record, secrets masked]
  end

  subgraph providers[Your providers · your keys]
    PA[Anthropic-format<br/>Anthropic · OpenRouter]
    PO[OpenAI-format<br/>OpenAI · OpenRouter · Ollama · DeepSeek]
  end

  DB[(SQLite + JSONL)]
  W[Reflection worker<br/>and judge]
  MEM[(Memories)]
  DASH[Dashboard and CLI]
  TOOLS[/tools server<br/>web read · search · subtitles/]

  CC --> S1
  OW --> S1
  OT --> S1
  S5 --> PA
  S5 --> PO
  S6 --> DB
  DB --> W --> MEM --> S4
  DB --> DASH
  OW -.-> TOOLS
```

## Why

Coding agents and chat UIs are expensive, opaque and forgetful. Commons sits in the one place that sees every request, so it can answer the questions a provider's console cannot:

- **What did that session cost, and why?** Per request, per conversation, per model, with cache hits counted.
- **Which model should have answered?** Measured routing with a savings figure, not a guess.
- **What does the assistant already know about me and this project?** Memory you can read, correct and delete.

## Features

| | |
|---|---|
| **Record** | Every request and response in SQLite plus one JSONL file per conversation: turns, tool calls joined to their results, tokens, cost, latency, typed errors. Secrets are masked before anything is stored. |
| **Cost** | Per-request pricing from your catalog (or the provider's reported cost), a cache-hit line, a daily spend warning and a hard cap. Commons's own calls are priced separately as overhead. |
| **Memory** | Project-scoped memories, added by hand or drawn from finished conversations by a reflection worker. Injected into the newest user message, never into `system`, so the provider's prompt cache survives. Hybrid vector + keyword search; a judge reconciles conflicts and nothing is ever overwritten silently. |
| **Routing** | `commons-auto` binds a conversation to a model by tier. For chats, a small classifier sizes the first message, with one upgrade allowed later and a savings estimate. Fallback to the next model of the tier on 429, 5xx or no connection, before the first byte. An optional Jev router (off until configured) decides first messages and checks every turn. |
| **Any model** | Claude Code served by any OpenAI-compatible model (OpenRouter, DeepSeek, Ollama) through Anthropic ↔ OpenAI translation, streaming and tool use included. OpenRouter's whole model list is discovered. |
| **Dashboard** | `/_commons/`: Overview, Inbox, Conversations, Memories, Reflection, Models, Cost, Routing, Errors, Tools, Compare, Annotations, Settings. Loopback only. |
| **Evals** | `compare` replays one request on several models; `eval` re-runs flagged requests; `baseline` and `baseline diff` measure the engine against a hand-picked benchmark set; `eval-retrieval` scores memory search. promptfoo runs through the gateway. |
| **Tool server** | `/tools` (OpenAPI): web read, search and subtitles for any client, off until enabled. |
| **Chat UI** | A ready Open WebUI + SearXNG setup with per-chat identity, memory, web search and voice. |

## Quick start

Requires Node ≥ 22.18, which runs TypeScript directly: there is no build step.

```bash
git clone https://github.com/eyalshub/Foundry.git commons && cd commons
npm install

export ANTHROPIC_API_KEY=...     # or OPENAI_API_KEY / OPENROUTER_API_KEY
npx commons init                 # writes commons.yaml from the example; refuses to overwrite
npx commons serve                # http://localhost:4000, loopback only
```

`serve` fails before opening the port when a referenced key is missing, names the variable, and prints the lines to set in your client.

**Claude Code** (API key login, not a claude.ai subscription):

```bash
export ANTHROPIC_BASE_URL=http://localhost:4000
export ANTHROPIC_MODEL=commons-auto            # or any model in your catalog
```

**OpenAI-format clients:** `OPENAI_BASE_URL=http://localhost:4000/v1`.

Then look:

```bash
npx commons cost --last          # what the last conversation cost, request by request
npx commons dashboard            # a fresh one-time link to the dashboard
```

## Configuration

Everything is in one file, `commons.yaml`, written by `init`; [`commons.example.yaml`](commons.example.yaml) shows every option. Keys are referenced as `$NAME` and read from the environment: they never reach the database, the logs or the dashboard. A model needs a name, a provider, its prices in USD per million tokens and a `tier` (`fast`, `balanced`, `code`, `deep`); Commons never guesses a tier from a name.

```yaml
providers:
  openrouter: { kind: openai, url: https://openrouter.ai/api/v1, key: $OPENROUTER_API_KEY, discover: true }
aliases:
  commons-auto: { pick: balanced }
spend:
  warn_usd: 5
  hard_usd: 20
```

## Command line

| Command | What it does |
|---|---|
| `commons init` / `serve` / `dashboard` | write the config, run the gateway, print a dashboard link |
| `commons cost [--last \| <conversation>]` | per-request usage and cost; `agent` and `overhead` totals |
| `commons memory …` | list, show, search, add, delete, restore and move memories |
| `commons reflect` | reflect finished conversations into memories now |
| `commons compare --models a,b …` | one prompt or recorded request on several models, side by side |
| `commons eval` | re-run flagged requests, or the benchmark set with `--label benchmark` |
| `commons baseline` / `baseline diff` | snapshot engine metrics over a range and compare two snapshots |
| `commons benchmark suggest` | rank recorded requests as benchmark candidates, with an optional strong-model review |
| `commons judge` | re-grade a sample of routing outcomes with a strong model |
| `commons eval-retrieval` | score memory search against a fixed set |
| `commons check` | scan the repository for private material |

Run `npx commons` with no arguments for the full usage.

## Security and privacy

- Listens on **loopback only**. The dashboard needs a one-time token, and pins the Host header.
- The client's own credential is dropped at the edge and replaced by the configured provider key: it is never forwarded, stored or logged.
- Bodies are masked (configured keys first, then pattern rules) **before** storage. `commons.yaml` and `.env` are gitignored.
- Anything Commons spends on its own account (classifier, judge, embeddings, dashboard actions) is bounded: each dashboard action shows its estimate and asks first, and all of them stop at `dashboard.daily_spend_cap_usd`.
- Web results are withheld from reflection, so a page can never write itself into memory.

## Guarantees the code keeps

- **Never pricier than passthrough.** Nothing is injected into `system`; a replayed trajectory's cache-read share is not lower than plain passthrough (`test/replay.test.ts`).
- **Never slower without bound.** Request-path work is bounded and fails open.
- **Unknown stays unknown.** Missing usage is `NULL`, an unpriceable row has unknown cost, never $0.
- **No silent loss.** A conflicting memory supersedes, it never overwrites; a failed reflection is counted as a failure, not as "nothing to remember".

## Repository layout

```
src/            the engine: server, forward, router, catalog, record, cost, config, tools
  memory/       store, search, reflection worker, judge
  translate/    Anthropic ↔ OpenAI request and stream translation
  dashboard/    metrics and the read API
ui/             the dashboard (Preact + htm, vendored, no build)
deploy/         Open WebUI + SearXNG setup, outside-agent contracts
evals/          promptfoo configs that run through the gateway
test/ fixtures/ vitest suites and invented traffic
docs/           architecture, per-module pages, roadmap
```

## Documentation

- [`docs/architecture.md`](docs/architecture.md): how the system fits together, the request path step by step.
- [`docs/modules/`](docs/modules/): one page per module with its exports, decisions, tests and limits.
- [`docs/roadmap.md`](docs/roadmap.md): milestones and what is open.
- [`deploy/chat-uis/README.md`](deploy/chat-uis/README.md): the Open WebUI setup.

## Development

```bash
npm test            # vitest: fixtures replayed through the real server against a mock provider
npm run typecheck
npm run check       # fails if a file mentions private material
```

1,066 tests in 55 files; none touches the network or a paid API. Every fixture is invented for this repository. Dependencies are `zod` and `yaml` only.

## Status and limits

Built and in daily use: recording, cost, memory, routing with fallback, model translation, the dashboard, the tool server, the Open WebUI setup and the evaluation commands. Jev routing is merged and stays off until you set `routing.jev`.

Not supported: claude.ai subscription login (Commons replaces the inbound credential with a configured API key), the OpenAI Responses API, and translating an OpenAI-format client to an Anthropic-kind model.

## License

[MIT](LICENSE)
