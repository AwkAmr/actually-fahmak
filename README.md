# Actually Fahmak

Desktop app and Discord bot for **Egyptian Arabic–English code-switched** voice meetings (`Electron` + `discord.js` + `@discordjs/voice` + `@snazzah/davey` for native Discord DAVE E2EE voice receive).

It joins a Discord voice channel, captures **each speaker's audio stream separately**, splits speech into natural turns on silence, and transcribes every turn through any compatible HTTP ASR server — either a **remote URL** (such as a hosted deployment) or an **external local server folder** launched right from the app.

## Accuracy Warning (Public vs. Private Model)

> **Important:** The optional built-in public model uses standard zero-shot `whisper-large-v3-turbo`. We know its Egyptian Arabic–English accuracy is rough — our private fine-tuned model is **not publicly released yet**. Downloading the public model is completely optional; skip it if you have access to the private model server or a hosted URL.

| Model (ArzEn Test Set) | Overall WER | Code-Switched WER | Status |
|---|---|---|---|
| Public `whisper-large-v3-turbo` (zero-shot) | **61.31%** | **64.24%** | Optional built-in download |
| Private model (fast variant) | **14.72%** | — | Not publicly released yet |
| Private model (best) | **13.37%** | — | Not publicly released yet |

## Features

- **Per-speaker isolated audio capture** with exact Discord display names (handles overlapping speech cleanly).
- **Three transcriber modes** with live `/health` monitoring:
  - **Built-in public model (optional download):** runs standard open-source Whisper locally inside the app with zero Python or terminal setup.
  - **Remote URL mode:** connect to any hosted `/health` + `/transcribe` endpoint.
  - **Local server folder mode:** pick an external local transcriber folder (such as a private server bundle) in the app and start/stop it directly.
- **Native Discord permissions:** `/record`, `/stop`, and `/status` are restricted to **Server Administrators** by default. Server owners can grant specific roles, users, or channels in **Discord → Server Settings → Integrations → Actually Fahmak**.
- **Built-in bilingual transcript viewer:** browse, read (with automatic Arabic RTL + English alignment), and copy saved `.md` transcripts.

## Download & Install (No Coding Required)

Download the latest installer from the **[Releases](https://github.com/AwkAmr/actually-fahmak/releases)** page:

- **Windows:** Download `Actually Fahmak Setup <version>.exe` and double-click to install.
- **Linux:** Download `Actually Fahmak-<version>.AppImage`, mark it executable, and run it.

Everything needed for Discord voice capture and the optional built-in public model is bundled inside the installer — no Node.js, Python, or terminal commands required.

## Run from Source

```bash
npm install
npm start
```

Prefer headless terminal mode (using `.env`)?

```bash
cp .env.example .env
# Edit .env with your DISCORD_BOT_TOKEN and ASR_API_URL
npm run bot
```

## Slash Commands

- `/record [model: large|turbo] [mode: fused|whisper|artst] [live: False|True]` — Joins your voice channel and records isolated per-speaker turns.
- `/stop` — Stops recording, leaves the voice channel, transcribes all turns chronologically, saves to `<transcripts>/<timestamp>_<channel>.md`, and uploads the `.md` file + preview in Discord.
- `/status` — Shows recording state and transcriber server health.

## Packaging Installers

```bash
# Windows installer (.exe)
npm run dist:win

# Linux AppImage
npm run dist:linux
```

## Tests & Voice Check

```bash
npm test
npm run check-voice
```
