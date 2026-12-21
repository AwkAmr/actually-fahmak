# Egyptian Arabic–English Code-Switching Discord ASR Bot

Locally hosted Discord bot (`discord.js` + `@discordjs/voice` + `@snazzah/davey` for native Discord DAVE E2EE voice receive) that joins a voice channel, records **each speaker's audio stream separately**, splits speech into natural turns on silence, and transcribes every turn using your local **Egyptian Arabic–English code-switching ASR server** (`arabic-code-switching-asr`).

## Architecture

```
Discord Voice Channel (DAVE E2EE per-user Opus via @discordjs/voice + @snazzah/davey)
   └── prism-media Opus Decoder (48 kHz stereo PCM -> WAV per speaker turn)
         └── POST http://127.0.0.1:8000/transcribe  (your local RTX 4070 FastAPI server)
               └── Chronological Markdown Transcript (.md attached + Discord preview)
```

## 1. Install & Configure

```bash
cd "../egyptian-english-cs-discord-asr-bot"
npm install
cp .env.example .env
# Edit .env and paste your DISCORD_BOT_TOKEN
```

## 2. Run Both Processes Locally

**Terminal 1 — Start your local ASR server** (inside `arabic-code-switching-asr`):

```bash
cd "../arabic-code-switching-asr"
.venv/bin/uvicorn api.main:app --host 127.0.0.1 --port 8000
```

**Terminal 2 — Start the Discord bot** (inside `egyptian-english-cs-discord-asr-bot`):

```bash
cd "../egyptian-english-cs-discord-asr-bot"
npm start
```

## 3. Slash Commands

- `/record [model: large|turbo] [mode: fused|whisper|artst] [live: False|True]` — Joins your voice channel and starts recording per-speaker turns.
  - `large` (default): `13.37%` WER, `4.8×` real time on RTX 4070 (`6.6 GB` VRAM).
  - `turbo`: `14.72%` WER, `14.1×` real time on RTX 4070 (`3.4 GB` VRAM).
  - `live: True` (default `False`): posts each speaker's line in the text channel as soon as they pause for `1.2 s`, then saves and uploads the full `.md` file on `/stop`.
- `/stop` — Stops recording, leaves the call, transcribes all turns chronologically, saves to `transcripts/<timestamp>_<channel>.md`, and uploads the `.md` file + preview to the text channel.
- `/status` — Shows current recording state and local ASR server health.

## Tests & Voice Check

```bash
npm test
npm run check-voice
```
