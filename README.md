# Egyptian Arabic–English Code-Switching Discord ASR Bot

Locally hosted Discord bot that joins a voice channel, records **each speaker's audio stream separately** (exact speaker labels, zero diarization errors), splits speech into natural turns on silence, and transcribes every turn using your local **Egyptian Arabic–English code-switching ASR server** (`arabic-code-switching-asr`).

## Architecture

```
Discord Voice Channel (per-user 48 kHz stereo PCM)
   └── TurnSink (splits per speaker on 1.2s silence / 25s max, downsamples to 16 kHz mono WAV)
         └── POST http://127.0.0.1:8000/transcribe  (your local RTX 4070 FastAPI server)
               └── Chronological Markdown Transcript (.md attached + Discord preview)
```

## 1. Create a Discord Bot Token (2 minutes)

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**.
2. Go to **Bot** → **Reset Token** and copy your token.
3. Under **OAuth2 → URL Generator**:
   - Scopes: `bot`, `applications.commands`
   - Bot Permissions: `Connect`, `Speak`, `Send Messages`, `Attach Files`, `Read Message History`
4. Open the generated invite URL and add the bot to your server.

## 2. Install & Configure

```bash
cd "../egyptian-english-cs-discord-asr-bot"
uv venv --python 3.12
uv pip install -e ".[dev]"
cp .env.example .env
# Edit .env and paste your DISCORD_BOT_TOKEN
```

## 3. Run Both Processes Locally

**Terminal 1 — Start your local ASR server** (inside `arabic-code-switching-asr`):

```bash
cd "../arabic-code-switching-asr"
.venv/bin/uvicorn api.main:app --host 127.0.0.1 --port 8000
```

**Terminal 2 — Start the Discord bot** (inside `discord-asr-bot`):

```bash
cd "../egyptian-english-cs-discord-asr-bot"
.venv/bin/python -m bot.main
```

## 4. Slash Commands

- `/record [model: large|turbo] [mode: fused|whisper|artst] [live: False|True]` — Joins your voice channel and starts recording per-speaker turns.
  - `large` (default): `13.37%` WER, `4.8×` real time on RTX 4070 (`6.6 GB` VRAM).
  - `turbo`: `14.72%` WER, `14.1×` real time on RTX 4070 (`3.4 GB` VRAM).
  - `live: True` (default `False`): posts each speaker's line in the text channel as soon as they pause for `1.2 s` (great with `turbo`), then saves and uploads the full `.md` file on `/stop`.
- `/stop` — Stops recording, leaves the call, transcribes all turns chronologically, saves to `transcripts/<timestamp>_<channel>.md`, and uploads the `.md` file + preview to the text channel.
- `/status` — Shows current recording state and local ASR server health.

## Tests

```bash
.venv/bin/pytest -q
```
