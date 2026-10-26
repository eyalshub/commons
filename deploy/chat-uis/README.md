# Chat UIs through Commons

The daily LibreChat and Open WebUI setup. Commons runs on the host on port 4000 (`commons serve`, with `clients.librechat` and `clients.openwebui` in `commons.yaml`, see the main README); both UIs reach it as `host.docker.internal`.

Each UI shows two groups of models:

- **Commons** (`/v1`): `commons-auto`, the aliases and the catalog models.
- **OpenRouter** (`/p/openrouter/v1`): OpenRouter's whole list, the featured catalog models first. Needs `discover: true` on the `openrouter` provider.

A smoke or spike never edits this folder or the running `lcspike`/`owui` containers (`docs/process.md`).

## LibreChat (`127.0.0.1:3080`)

```bash
cp deploy/chat-uis/.env.example deploy/chat-uis/.env    # then fill in every <...>
docker compose -f deploy/chat-uis/docker-compose.yml up -d
```

- `.env` is gitignored and holds the secrets; `.env.example` lists every variable.
- The compose project is named `lcspike`, so the existing volumes `lcspike_lc-mongo` (the account and its chats) and `lcspike_lc-meili` are reused. Never run `down -v`: it deletes them.
- Moving from another compose file onto this one: `docker compose -p lcspike -f <old file> down` (no `-v`), then `up -d` here. Copy `CREDS_KEY`, `CREDS_IV`, `JWT_SECRET`, `JWT_REFRESH_SECRET` and `MEILI_MASTER_KEY` from the old `.env`: new values log everyone out and make stored credentials unreadable.
- `librechat.yaml` has the endpoints `Commons` and `OpenRouter`, both with the token `COMMONS_LIBRECHAT_TOKEN`; the Anthropic endpoint goes to Commons through `ANTHROPIC_REVERSE_PROXY`.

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

Without the prefix both connections list some of the same ids (the catalog's OpenRouter models) and the menu cannot tell them apart. Task Model, memory and the per-chat header: see the main README.

## Tools from Commons

With `tools.reach.enabled: true` in `commons.yaml` (main README, "Tools: agent-reach through Commons"), Commons serves `reach_read`, `reach_search` and `reach_subtitle` at `http://host.docker.internal:4000/tools/openapi.json`. Register that URL once per UI; every model in that UI then has the tools.

- **Open WebUI**: לוח ניהול → הגדרות → אינטגרציות → שרתי כלים חיצוניים (Admin Panel → Settings → Integrations → External Tool Servers) → add: URL `http://host.docker.internal:4000/tools/openapi.json` (the spec URL, exactly: its loader fetches the URL given), auth **Bearer**, key = the value of `COMMONS_OPENWEBUI_TOKEN`. Save; the three tools appear in every chat's tool list (the wrench under the input), no model setting involved. Nothing in the `docker run` line changes.
- **LibreChat**: `librechat.yaml` has `actions.allowedDomains: [host.docker.internal]`. On an agent of the Commons endpoint: Actions → create → import the same URL (or paste the document), authentication **API Key**, key = the value of `COMMONS_LIBRECHAT_TOKEN`, sent as `Authorization: Bearer <key>`. LibreChat reads the document's `servers[0].url`, which Commons builds from the request's Host header, so the Action calls back the address it fetched from. The recorded tool name is still to be captured from a `tool_calls` row after LibreChat's move onto this compose file; until then it is not in `memory.withheld_tools`.

A call without a profile token is a 401 whatever `require_token` says.
