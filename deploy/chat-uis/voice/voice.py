"""Switch Open WebUI's speech-to-text / text-to-speech provider. Runs inside the owui container (it writes Open WebUI's own config table).

  docker exec -i owui python - stt local  < deploy/chat-uis/voice/voice.py
  docker exec -i owui python - tts openai < deploy/chat-uis/voice/voice.py
  docker exec -i owui python - show       < deploy/chat-uis/voice/voice.py

Then `docker restart owui` (the Whisper model is loaded once per process). "$NAME" values are read from the container's env (.env.owui).
"""

import json
import os
import sqlite3
import sys
import time

DB = "/app/backend/data/webui.db"

STT = {
    # Free, on this PC (the default). ~5 s per sentence on this CPU; Hebrew with mistakes ("עדכון" for "מתכון").
    "local": {"audio.stt.engine": "", "audio.stt.whisper_model": "small"},
    # Free, on this PC: ivrit-ai's Hebrew-trained Whisper, word-perfect on the test sentence, but minutes per sentence with Docker's 3.7GB
    # (2026-11-18). Worth it only with more RAM for Docker (Docker Desktop → Resources) or a GPU. Already downloaded into owui-data.
    "local-hebrew": {"audio.stt.engine": "", "audio.stt.whisper_model": "ivrit-ai/whisper-large-v3-turbo-ct2"},
    # Free: the browser's own recognition (Chrome/Edge send the audio to Google/Microsoft). Only for the microphone button:
    # the voice call (headphones) always transcribes on the server, so it fails under this profile.
    "browser": {"audio.stt.engine": "web"},
    # Groq: free tier, Whisper large-v3-turbo in the cloud, very fast. Key: console.groq.com.
    "groq": {
        "audio.stt.engine": "openai",
        "audio.stt.openai.api_base_url": "https://api.groq.com/openai/v1",
        "audio.stt.openai.api_key": "$GROQ_API_KEY",
        "audio.stt.model": "whisper-large-v3-turbo",
    },
    # OpenAI, paid (~$0.003/min). gpt-4o-transcribe is the more accurate, ~2x the price.
    "openai": {
        "audio.stt.engine": "openai",
        "audio.stt.openai.api_base_url": "https://api.openai.com/v1",
        "audio.stt.openai.api_key": "$OPENAI_API_KEY",
        "audio.stt.model": "gpt-4o-mini-transcribe",
    },
    # Azure Speech: free tier F0 = 5 audio hours a month. Key + region from the Azure portal (Speech resource).
    "azure": {
        "audio.stt.engine": "azure",
        "audio.stt.azure.api_key": "$AZURE_SPEECH_KEY",
        "audio.stt.azure.region": "$AZURE_SPEECH_REGION",
        "audio.stt.azure.locales": "he-IL",
    },
}

TTS = {
    # Free: Microsoft Edge neural voices through the `tts` service in docker-compose.yml.
    "edge": {
        "audio.tts.engine": "openai",
        "audio.tts.openai.api_base_url": "http://tts:5050/v1",
        "audio.tts.openai.api_key": "local",  # the service ignores it; Open WebUI wants a value
        "audio.tts.model": "tts-1",
        "audio.tts.voice": "he-IL-HilaNeural",
    },
    "edge-male": {
        "audio.tts.engine": "openai",
        "audio.tts.openai.api_base_url": "http://tts:5050/v1",
        "audio.tts.openai.api_key": "local",
        "audio.tts.model": "tts-1",
        "audio.tts.voice": "he-IL-AvriNeural",
    },
    # The browser's own voices (Windows: needs a Hebrew voice installed). No server work.
    "browser": {"audio.tts.engine": ""},
    # OpenAI, paid. Speaks Hebrew with an accent; voices: alloy, ash, coral, echo, nova, sage, shimmer...
    "openai": {
        "audio.tts.engine": "openai",
        "audio.tts.openai.api_base_url": "https://api.openai.com/v1",
        "audio.tts.openai.api_key": "$OPENAI_API_KEY",
        "audio.tts.model": "gpt-4o-mini-tts",
        "audio.tts.voice": "coral",
    },
    # ElevenLabs: the most natural; eleven_v3 speaks Hebrew. Pick the voice afterwards in Admin Settings → Audio (the list comes from your account).
    "elevenlabs": {
        "audio.tts.engine": "elevenlabs",
        "audio.tts.api_key": "$ELEVENLABS_API_KEY",
        "audio.tts.model": "eleven_v3",
    },
    # Azure Speech: free tier F0 = 0.5M characters a month; the same Hebrew voices as edge, on an official API.
    "azure": {
        "audio.tts.engine": "azure",
        "audio.tts.api_key": "$AZURE_SPEECH_KEY",
        "audio.tts.azure.speech_region": "$AZURE_SPEECH_REGION",
        "audio.tts.voice": "he-IL-HilaNeural",
    },
}


def resolve(value):
    if isinstance(value, str) and value.startswith("$"):
        found = os.environ.get(value[1:])
        if not found:
            sys.exit(f"{value[1:]} is not set in owui's env: add it to deploy/chat-uis/.env.owui, then docker compose up -d open-webui")
        return found
    return value


def show(db):
    for key, value in db.execute("select key, value from config where key like 'audio.stt.%' or key like 'audio.tts.%' order by key"):
        if "key" in key.split(".")[-1] and value not in ('""', "null"):
            value = '"***"'
        print(f"{key} = {value}")


def main(args):
    db = sqlite3.connect(DB)
    if args[:1] == ["show"]:
        return show(db)
    table = {"stt": STT, "tts": TTS}.get(args[0] if args else "")
    if table is None or len(args) != 2 or args[1] not in table:
        sys.exit(f"usage: show | stt {{{','.join(STT)}}} | tts {{{','.join(TTS)}}}")
    rows = {key: resolve(value) for key, value in table[args[1]].items()}  # resolve all first: a missing key changes nothing
    now = int(time.time())
    with db:
        for key, value in rows.items():
            db.execute(
                "insert into config (key, value, updated_at) values (?, ?, ?) on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at",
                (key, json.dumps(value), now),
            )
    print(f"{args[0]} -> {args[1]}: {', '.join(rows)}. Now: docker restart owui")


main(sys.argv[1:])
