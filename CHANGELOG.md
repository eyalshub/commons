# Changelog

Notable changes, newest first. Planned work is in [ROADMAP.md](ROADMAP.md).

## 0.1.0 · 2026-12-10

The first tagged release: everything built from October to December 2026, listed below by month.

### December 2026

- **Project page:** a public README with the system map and the model-selection flow, CI on Node 22 and the current LTS on Linux and Windows, a security policy and this changelog.

- **Benchmark set (M10.6):** mark requests for the benchmark by hand; `commons benchmark suggest` ranks candidates by measurable trouble, with an optional strong-model review that estimates its cost first; `commons eval --label benchmark` runs the set on the current engine.
- **Routing on the Conversation page (M11):** every routing decision of a chat, with who decided and why.
- **Spend guard before routing:** the daily hard cap is checked before any classifier or Jev call, so a refused request pays for none.
- **Step-aware tool routing:** mid-turn tool rounds can go to a cheaper `routing.tool_worker`; rounds are capped (`max_tool_rounds`), oversized tool results are trimmed without breaking the prompt cache, and the model is told to wrap up as the cap nears.

### November 2026

- **Jev router:** TypeSafe's Jev decides a chat's first message and checks every turn; the ladder classifier, then the free rules, are its fallbacks. Off until `routing.jev` is set.
- **Guardrail Atlas, first part:** refusal detection and the `guardrails:` config section, not yet wired into the request path.
- **Outside agents:** OpenClaw beside Commons, in a Docker sandbox with no network; a read-only agent over project clones, reachable as `openclaw/read` or with `@read` from any chat.
- **Open WebUI stability:** a forced final answer after the tool-round cap, so long tool loops end with an answer.
- **Routing ladder (M11 v2):** a classifier gives each chat a family (chat, code, deep) and a 1–5 complexity; the chat binds a random model of the matching rung and may move up one rung. Reflection grades the outcome, `commons judge` re-grades a sample with a strong model, and the Routing page shows savings, regret and agreement.
- **Chef agent:** cited cookbook tools on `/tools` (`dish_lookup`, `pantry_match`, `cookbook_read`) and an Open WebUI preset.
- **Measurement baseline (M10.6):** engine metrics per day, `commons baseline` and `baseline diff`, the Tools and Compare pages.
- **Stable base (M10.5):** daily spend warning and hard cap with "Allow more today", per-project reflection opt-out, `serve` at logon, a daily online database backup.
- **Model discovery (M6.5):** a provider's whole model list, served per provider at `/p/<provider>/v1`.
- **Tool server (M7.5):** `/tools` with web read, search and subtitles for any client with a token.

### October 2026

- **Memory search v2 (M10):** hybrid vector + BM25 search, dedup, chunked reflection, `commons eval-retrieval`.
- **Reliability and memory safety (M7):** tier fallback on 429, 5xx or no connection; web results withheld from reflection; a byte budget for memory; Claude Code `SessionEnd` hook.
- **Chat clients and dashboard (M6):** Open WebUI and LibreChat with per-chat identity and memory; the dashboard at `/_commons/`.
- **The gateway (M1–M5):** passthrough with recording and cost, the CLI, memory with states and injection, the reflection worker, `commons-auto` and `compare`, Anthropic ↔ OpenAI translation.
