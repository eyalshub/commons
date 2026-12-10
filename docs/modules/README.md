# Module pages

One page per module, each with the same six sections: what it does, what it exports and who uses it, decisions not in the plan, how to test, known limits, and what the next stage needs to know. How the modules fit together is in [`../architecture.md`](../architecture.md); how a page is written is in [`../development.md`](../development.md).

Pages cite the spec and plan sections a module was built from (`spec §5.2`, `plan Task 4`). Those design documents are kept in the project's internal archive and are not published; each page stands on its own without them.

## Request path

| Page | What it covers |
|---|---|
| [server](server.md) | The gateway on `node:http`: validate, identify, route, forward, record |
| [profiles](profiles.md) | Client tokens and chat mode: per-chat conversations, turns, side calls |
| [redact-and-identity](redact-and-identity.md) | Secret masking; conversation and project identity |
| [stable-base](stable-base.md) | Daily spend guard, per-project opt-out, backup, `serve` at logon |
| [router](router.md) | `commons-auto`: binding a conversation to one model |
| [smart-route](smart-route.md) | Chat routing: classifier, ladder, Jev, upgrades, step-aware tool routing |
| [fallback](fallback.md) | The next model of the tier on 429, 5xx or no connection |
| [context](context.md) | Memory injection that keeps the prompt cache intact |
| [forward](forward.md) | Sending to the provider and streaming back |
| [translate](translate.md) | Anthropic ↔ OpenAI requests and streams |
| [record-and-turns](record-and-turns.md) | The database, recorded rows, turns and tool calls |

## Memory

| Page | What it covers |
|---|---|
| [memory-store](memory-store.md) | The `memories` table and its three-state lifecycle |
| [memory-save](memory-save.md) | The one write path: mask, embed, judge, save |
| [reflect](reflect.md) | Turning a conversation into memory candidates |
| [worker](worker.md) | The background reflection worker |
| [sensors](sensors.md) | Daily counters and alerts that the memory pipeline runs |
| [memory-cli](memory-cli.md) | `commons memory` |

## Measurement and evaluation

| Page | What it covers |
|---|---|
| [metrics](metrics.md) | Every dashboard metric, over covering indexes |
| [baseline](baseline.md) | `commons baseline` and `baseline diff` |
| [benchmark](benchmark.md) | The hand-picked benchmark set and its candidates |
| [eval](eval.md) | `commons eval`: re-running flagged requests |
| [compare](compare.md) | One request on several models, side by side |
| [judge](judge.md) | `commons judge`: re-grading routing outcomes |
| [cost-and-cli](cost-and-cli.md) | Pricing and the `cost` command |
| [evidence](evidence.md) | Engine runs, schema migrations, events |
| [guardrails](guardrails.md) | Refusal detection for the Guardrail Atlas (in progress) |

## Platform

| Page | What it covers |
|---|---|
| [config-and-catalog](config-and-catalog.md) | `commons.yaml`, defaults, the model catalog |
| [discovery](discovery.md) | Provider model lists, refreshed in the background |
| [llm](llm.md) | Commons's own model calls, priced as overhead |
| [tools](tools.md) | The `/tools` server and its six tools |
| [cookbook](cookbook.md) | The chef's cited cookbook corpus and queries |
| [dashboard-api](dashboard-api.md) | The dashboard's HTTP API, auth and spend cap |
| [ui](ui.md) | The dashboard's browser side |
