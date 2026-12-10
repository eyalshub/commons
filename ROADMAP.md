# Roadmap

Where Commons stands, milestone by milestone. A milestone starts from a need seen in real use (the dashboard's data), not from a list.

**Status words:** **done** (built, reviewed, merged) · **closing** (built and merged; acceptance or a live check still open) · **in progress** · **next** (agreed, not started) · **parked** (stopped on purpose, kept).

## Done

| Milestone | What it delivered |
|---|---|
| M1–M5 | Passthrough gateway, recording, cost and the CLI · memory (store, states, injection) · reflection worker · `commons-auto` routing and `compare` · Anthropic ↔ OpenAI translation |
| M6 | Chat clients (Open WebUI, LibreChat) with per-chat identity, evidence tables, the dashboard |
| M6.5 | Model discovery: a provider's whole model list, served per provider at `/p/<provider>/v1` |
| M7 | Reliability and memory safety: tier fallback, web results withheld from reflection, memory byte budget, Claude Code `SessionEnd` hook |
| M7.5 | Tool server `/tools`: web read, search and subtitles for any client |
| M10 | Memory search v2: hybrid vector + BM25, dedup, chunked reflection, `eval-retrieval` |
| M10.5 | Stable base: daily spend warning and hard cap, per-project memory opt-out, `serve` at logon, daily database backup |

## Closing

| Milestone | Built | Still open |
|---|---|---|
| M10.6 Measurement baseline | Engine metrics, `baseline` and `baseline diff`, Tools and Compare pages, the benchmark set (`benchmark suggest`, `eval --label benchmark`) | Picking the first benchmark set by hand |
| M11 Cost-aware routing | Chat sizing by classifier with one upgrade, the routing ladder (family + difficulty → rung), savings and regret on the Routing page, `commons judge` | A short paid live check |
| Jev router | Jev decides first messages and checks every turn, with the ladder and the rules as fallbacks | Off until `routing.jev` is configured |
| Chef agent | Cited cookbook tools on `/tools` and an Open WebUI preset | Acceptance on the real corpus |
| Outside agents | OpenClaw beside Commons: sandboxed, Commons as its only provider, a read-only agent live | The write agent, with approval and a branch return |

## In progress

- **Guardrail Atlas:** refusal and over-refusal rates per model, category and language. Refusal detection is built; its tables and dashboard are next.
- **Open WebUI tuning:** fewer tools per request by model preset, measured against the baseline.

## Next

- **Per-client budgets:** a daily cap and a rate limit for each client token, beside the global cap, so one runaway agent cannot spend the whole day's budget.
- **Evals over live traffic (M12):** loop and tool-error detection, a sampled live judge, quality-drop alerts.
- **LLM wiki (M13):** research pages built from web-search turns, readable by the model and on the dashboard.
- **Context editing:** clear old tool results inside Commons, and cleaner page extraction on `/tools`.
- **MCP on the tool server:** the `/tools` set offered over MCP as well as OpenAPI.

## Parked

- **Voice agent:** a realtime talker with an `ask_commons` tool. No use case yet.
- **LibreChat in daily use:** still supported and configured in [`deploy/chat-uis/`](deploy/chat-uis/README.md); Open WebUI is the daily UI.
- **Semantic cache for chats:** only if the data shows repeated questions.
