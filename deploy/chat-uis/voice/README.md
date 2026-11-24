# Voice in Open WebUI (listen + speak, Hebrew)

Open WebUI does both halves itself: speech-to-text (STT) turns the microphone into the message, text-to-speech (TTS) reads the answer. The chat model still goes through Commons as usual; the audio does not (Commons has no `/v1/audio/*` routes, so never point an audio URL at port 4000).

## The default (free, set up 2026-11-18)

| | Engine | Where it runs |
|---|---|---|
| STT | local Whisper, model `small`, `WHISPER_LANGUAGE=he`, `WHISPER_VAD_FILTER=true` | inside `owui`, CPU; the model is in the `owui-data` volume |

Measured 2026-11-18 on this PC with one 7-second Hebrew sentence: `base` 2.5 s with many mistakes, `small` 5.5 s with a few, ivrit-ai's Hebrew model word-perfect but minutes long (Docker has 3.7GB RAM). For accurate free Hebrew right now: `stt groq`.
| TTS | `tts` service: Edge neural voice `he-IL-HilaNeural`, OpenAI-style API at `http://tts:5050/v1` | its own container, sends the text to Microsoft |

Use it: in a chat, the microphone button dictates a message; the headphones button is a voice call (it listens, answers, speaks, and listens again). The speaker icon under any answer reads it aloud. The browser asks once for the microphone: allow it for `localhost:3000`.

## Switching provider

`voice.py` writes Open WebUI's own settings (the same ones as Admin Settings → Audio), so a switch survives restarts and can be undone:

```bash
docker exec -i owui python - show < deploy/chat-uis/voice/voice.py          # what is set now (keys masked)
docker exec -i owui python - stt groq < deploy/chat-uis/voice/voice.py      # or: local, local-small, browser, openai, azure
docker exec -i owui python - tts elevenlabs < deploy/chat-uis/voice/voice.py # or: edge, edge-male, browser, openai, azure
docker restart owui
```

Back to the default: `stt local` and `tts edge`.

| Profile | Cost | Key in `.env.owui` | Notes |
|---|---|---|---|
| `stt local` | free | – | Whisper `small`, ~5 s a sentence, some Hebrew mistakes |
| `stt local-hebrew` | free | – | ivrit-ai Hebrew model: accurate, too slow without more Docker RAM or a GPU |
| `stt browser` | free | – | Chrome/Edge recognition, microphone button only (the voice call fails); audio goes to Google/Microsoft |
| `stt groq` | free tier | `GROQ_API_KEY` | Whisper large-v3-turbo in the cloud, under a second |
| `stt openai` | ~$0.003/min | `OPENAI_API_KEY` | `gpt-4o-mini-transcribe` |
| `stt azure` | free tier 5 h/month | `AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION` | locale `he-IL` |
| `tts edge` / `edge-male` | free | – | Hila / Avri; unofficial Microsoft endpoint |
| `tts browser` | free | – | needs a Hebrew voice in Windows |
| `tts openai` | ~$0.015/min of speech | `OPENAI_API_KEY` | `gpt-4o-mini-tts`, voice `coral`; Hebrew with an accent |
| `tts elevenlabs` | paid (free trial credits) | `ELEVENLABS_API_KEY` | `eleven_v3`; choose the voice in Admin Settings → Audio |
| `tts azure` | free tier 0.5M chars/month | `AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION` | the Hila voice on the official API |

A key goes in `deploy/chat-uis/.env.owui` (the commented lines are there), then `docker compose up -d open-webui` so the container sees it, then the `voice.py` line. `voice.py` stops without changing anything when a key it needs is missing.

## When it breaks

- **No sound, `tts` logs show 403 from `speech.platform.bing.com`**: Microsoft blocked the edge-tts version. `docker compose build --no-cache tts && docker compose up -d tts`.
- **Microphone does nothing**: the browser blocked it (lock icon next to the address → microphone → allow), or the page is opened by a non-localhost address (browsers allow the microphone only on https or localhost).
- **The first dictation takes long**: Whisper loads the model on first use after a restart (~15 s).
- **Check each half alone**: `curl http://127.0.0.1:5050/v1/audio/speech -H "Content-Type: application/json" -d '{"input":"hello","voice":"he-IL-HilaNeural"}' -o t.mp3`; `docker logs owui 2>&1 | grep -i "Detected language"` after a dictation.
- Do not `pip install` inside `owui`: the next `docker compose up` recreates the container and the change is gone. The image already ships `faster-whisper`.
