# openai-edge-tts with a current edge-tts: Microsoft rejects old clients (403 on the websocket, seen 2026-11-18 with 7.2.7).
# When speech breaks again with a 403: docker compose build --no-cache tts && docker compose up -d tts
FROM travisvn/openai-edge-tts:latest
RUN pip install --no-cache-dir -q -U edge-tts
