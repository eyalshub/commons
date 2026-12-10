# Chat UIs through Commons

The daily LibreChat and Open WebUI setup. Commons runs on the host on port 4000 (`commons serve`, with `clients.librechat` and `clients.openwebui` in `commons.yaml`, see "Commons side" below); both UIs reach it as `host.docker.internal`.

Each UI shows three groups of models, one per key:

- **Commons** (`/v1`): `commons-auto`, the aliases and the catalog models.
- **OpenRouter** (`/p/openrouter/v1`): OpenRouter's whole list, the featured catalog models first. Needs `discover: true` on the `openrouter` provider.
- **OpenAI** (`/p/openai/v1`): the catalog models whose provider is `openai` (your own OpenAI key). Anthropic on its own key is the same recipe once `ANTHROPIC_API_KEY` exists: an `anthropic` provider, `claude-*` catalog entries with prices, and `ANTHROPIC_REVERSE_PROXY` pointed at `/p/anthropic`; until then the Anthropic endpoint is served by OpenRouter.

## Commons side

Each UI gets its own client profile in `commons.yaml`:

```yaml
aliases:
  commons-auto: { pick: balanced }
  commons-task: { pick: fast }        # titles, tags and follow-ups from the UIs

clients:
  openwebui: { token: $COMMONS_OPENWEBUI_TOKEN, mode: chat, project: personal, side_models: [commons-task], session_header: x-openwebui-chat-id }
  librechat: { token: $COMMONS_LIBRECHAT_TOKEN, mode: chat, project: personal, side_models: [commons-task] }
```

- **Tokens.** A long random string each (`openssl rand -hex 24`, at least 16 characters), exported before `serve` like a provider key. A token is only compared as a hash, never forwarded, stored or logged.
- **Conversations.** Open WebUI's per-chat header names the conversation; otherwise the system prompt, the tools and the first user message do.
- **Memory and date.** With memory on, every chat turn gets the relevant memories and today's date in its newest user message. Turn the UI's own memory off: Commons remembers for both UIs.
- **Side calls.** Titles, tags and follow-ups (a model in `side_models`, or the UI's own task prompts) get no memory and open no turn.
- **Reaching the host.** Containers reach Commons as `host.docker.internal` (`extra_hosts: host.docker.internal:host-gateway`); Commons itself still listens on loopback only.

A smoke or spike never edits this folder or the running `lcspike`/`owui` containers (see [`docs/development.md`](../../docs/development.md)).

## LibreChat (`127.0.0.1:3080`)

```bash
cp deploy/chat-uis/.env.example deploy/chat-uis/.env    # then fill in every <...>
docker compose -f deploy/chat-uis/docker-compose.yml up -d
```

- `.env` is gitignored and holds the secrets; `.env.example` lists every variable.
- The compose project is named `lcspike`, so the existing volumes `lcspike_lc-mongo` (the account and its chats) and `lcspike_lc-meili` are reused. Never run `down -v`: it deletes them.
- Moving from another compose file onto this one: `docker compose -p lcspike -f <old file> down` (no `-v`), then `up -d` here. Copy `CREDS_KEY`, `CREDS_IV`, `JWT_SECRET`, `JWT_REFRESH_SECRET` and `MEILI_MASTER_KEY` from the old `.env`: new values log everyone out and make stored credentials unreadable.
- `librechat.yaml` has the endpoints `Commons`, `OpenRouter` and `OpenAI`, all with the token `COMMONS_LIBRECHAT_TOKEN`; the Anthropic endpoint goes to Commons through `ANTHROPIC_REVERSE_PROXY`.

## Open WebUI (`127.0.0.1:3000`, container `owui`)

```bash
docker run -d --name owui --restart unless-stopped -p 127.0.0.1:3000:8080 \
  --add-host host.docker.internal:host-gateway \
  -e OPENAI_API_BASE_URL=http://host.docker.internal:4000/v1 \
  -e OPENAI_API_KEY=<the value of COMMONS_OPENWEBUI_TOKEN> \
  -e ENABLE_FORWARD_USER_INFO_HEADERS=true \
  -e RAG_EMBEDDING_MODEL_AUTO_UPDATE=False \
  -v open-webui:/app/backend/data ghcr.io/open-webui/open-webui:main
```

The data volume holds the account, chats and settings. Before recreating the container, read its real name with `docker inspect owui --format "{{json .Mounts}}"` and use that in `-v`: another name starts an empty Open WebUI.

Connections are set in the UI, not by env: the `OPENAI_API_*` variables only seed a new data volume, after that Open WebUI keeps its own settings. Admin Settings → Connections → OpenAI API:

1. `http://host.docker.internal:4000/v1`, key: the value of `COMMONS_OPENWEBUI_TOKEN`, no prefix. The Commons models.
2. Add a connection: `http://host.docker.internal:4000/p/openrouter/v1`, the same key, **Prefix ID** `openrouter`. Its models show as `openrouter.<id>` (for example `openrouter.z-ai/glm-5.3`); Open WebUI strips the prefix before it sends the request, so Commons sees the plain OpenRouter id.
3. Add a connection: `http://host.docker.internal:4000/p/openai/v1`, the same key, **Prefix ID** `openai`. Its models show as `openai.gpt-6-luna`.

Without the prefix the connections list some of the same ids (the catalog's OpenRouter models) and the menu cannot tell them apart. Task Model, memory and the per-chat header: see the main README.

## Web search (SearXNG, `127.0.0.1:8888`)

The compose file also runs SearXNG, a local metasearch engine with no API key (`searxng/settings.yml`; the secret is `SEARXNG_SECRET` in `.env`). Both UIs use it:

- **LibreChat** is configured in `librechat.yaml` (`webSearch`): SearXNG finds, Keenable fetches the pages (an outside service with no key: it sees the URLs it fetches), no reranker. In LibreChat create an agent on the Commons endpoint and turn on its Web Search capability. If LibreChat rejects `searxng:8080` as a private address, put the container's IP (`docker inspect lcspike-searxng-1`) in `allowedAddresses` instead.
- **Open WebUI** is set in the UI: Admin Settings → Web Search → on, engine `searxng`, query URL `http://host.docker.internal:8888/search?q=<query>`. The globe button under the chat input turns search on for a chat.

Page extraction for Open WebUI's `fetch_url`: service `extract` (trafilatura, `127.0.0.1:8889`), started with `docker compose up -d --build --no-deps extract`. Admin Settings → Web Search → Web Loader Engine `external`, URL `http://host.docker.internal:8889`, API key any non-empty text (the field is required; the service ignores it), URL fetch content limit `30000`. Without it Open WebUI sends the whole page text (one news page was 176k characters). Why and the numbers: `docs/notes/chat-clients.md` § Web search cost.

YouTube / GitHub / V2EX reading: service `reach` (Agent Reach CLI behind an OpenAPI wrapper, `127.0.0.1:8890`), started with `docker compose up -d --build --no-deps reach`. Admin Settings → Integrations → External Tool Servers → add: type OpenAPI, URL `http://host.docker.internal:8890`, auth none. Turn it on per chat under Integrations. Other links get "use fetch_url"; logins are not set up in the container on purpose.

Check it answers: `curl "http://127.0.0.1:8888/search?q=test&format=json"` returns JSON (a 403 means `formats` lacks `json`). Google may rate-limit the container after many queries; the other engines keep answering. The main README's web-search sections say how the results are recorded and kept out of reflection.

## Voice (listen and speak)

Local Whisper for speech-to-text and the `tts` service (Edge Hebrew voices, `127.0.0.1:5050`) for text-to-speech, both free. Started with `docker compose up -d --build tts open-webui`. Setup, switching to OpenAI / Groq / ElevenLabs / Azure, and troubleshooting: `voice/README.md`.

## Tools from Commons

With `tools.reach.enabled: true` in `commons.yaml` (main README, "Tools: agent-reach through Commons"), Commons serves `reach_read`, `reach_search` and `reach_subtitle` at `http://host.docker.internal:4000/tools/openapi.json`. Register that URL once per UI; every model in that UI then has the tools.

- **Open WebUI**: לוח ניהול → הגדרות → אינטגרציות → שרתי כלים חיצוניים (Admin Panel → Settings → Integrations → External Tool Servers) → add: URL `http://host.docker.internal:4000/tools/openapi.json` (the spec URL, exactly: its loader fetches the URL given), auth **Bearer**, key = the value of `COMMONS_OPENWEBUI_TOKEN`. Save; the three tools appear in every chat's tool list (the wrench under the input), no model setting involved. Nothing in the `docker run` line changes.
- **LibreChat**: `librechat.yaml` has `actions.allowedDomains: [host.docker.internal]`. On an agent of the Commons endpoint: Actions → create → import the same URL (or paste the document), authentication **API Key**, key = the value of `COMMONS_LIBRECHAT_TOKEN`, sent as `Authorization: Bearer <key>`. LibreChat reads the document's `servers[0].url`, which Commons builds from the request's Host header, so the Action calls back the address it fetched from. The recorded tool name is still to be captured from a `tool_calls` row after LibreChat's move onto this compose file; until then it is not in `memory.withheld_tools`.

A call without a profile token is a 401 whatever `require_token` says.
