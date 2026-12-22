<div align="center">

<img src="build/icon.png" alt="Actually Fahmak icon" width="84" />

<h1>Actually <span dir="rtl">فاهمك</span></h1>

<p>
  Desktop app and Discord voice bot that records every speaker separately and transcribes Egyptian Arabic-English code-switched meetings into clean bilingual Markdown.
  <br />
  <br />
  <a href="https://github.com/AwkAmr/actually-fahmak/releases/latest"><strong>Download latest installer &raquo;</strong></a>
  <br />
  <br />
  <a href="#demo">Demo</a>
  &nbsp;/&nbsp;
  <a href="#features">Features</a>
  &nbsp;/&nbsp;
  <a href="#accuracy-public-vs-private-model">Accuracy</a>
  &nbsp;/&nbsp;
  <a href="#quick-start">Quick start</a>
  &nbsp;/&nbsp;
  <a href="#slash-commands">Commands</a>
  &nbsp;/&nbsp;
  <a href="#transcriber-modes">Transcriber modes</a>
  &nbsp;/&nbsp;
  <a href="#development">Development</a>
</p>

[![Release](https://img.shields.io/github/v/release/AwkAmr/actually-fahmak?style=for-the-badge&color=ffb45e&labelColor=0a151c)](https://github.com/AwkAmr/actually-fahmak/releases/latest)
![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-2f6f8f?style=for-the-badge&labelColor=0a151c)
![DAVE E2EE](https://img.shields.io/badge/Discord-DAVE%20E2EE-1e7a56?style=for-the-badge&labelColor=0a151c)
[![License: MIT](https://img.shields.io/badge/license-MIT-a43d18?style=for-the-badge&labelColor=0a151c)](LICENSE)

</div>

<details>
  <summary>Table of contents</summary>
  <ol>
    <li><a href="#about">About</a></li>
    <li><a href="#demo">Demo</a></li>
    <li><a href="#features">Features</a></li>
    <li><a href="#accuracy-public-vs-private-model">Accuracy (public vs. private model)</a></li>
    <li><a href="#built-with">Built with</a></li>
    <li><a href="#quick-start">Quick start</a></li>
    <li><a href="#slash-commands">Slash commands</a></li>
    <li><a href="#transcriber-modes">Transcriber modes</a></li>
    <li><a href="#development">Development</a></li>
    <li><a href="#contributing">Contributing</a></li>
    <li><a href="#license">License</a></li>
  </ol>
</details>

---

## About

<p align="center">
  <img src="docs/assets/app-studio.png" alt="Actually Fahmak desktop console showing Discord bot status, transcriber health check, active voice recordings, and permissions guide." width="760" />
</p>

Most meeting transcribers record one mixed audio track and try to guess who spoke when, which breaks down whenever people talk over each other or switch between Egyptian Arabic and English mid-sentence.

**Actually Fahmak** takes advantage of Discord's per-user voice streams:

```text
Discord Voice Channel (per-speaker DAVE E2EE Opus streams)
  └── Isolated 48 kHz PCM -> silence-split speaker turns (exact Discord display names)
        └── Transcriber backend (Remote URL / Local server folder / Optional built-in public model)
              └── Chronological bilingual Markdown (.md uploaded to Discord + RTL viewer in app)
```

Even if three people talk at the exact same time, the bot captures three separate audio clips with 100% exact speaker attribution and zero cross-talk.

---

## Demo

https://github.com/user-attachments/assets/5f824f1b-96ef-4c42-91d5-bb6c7be10757

<sub>26-second overview of Discord voice capture, the desktop console, and Arabic RTL transcripts. Background music: "Saturday Morning" by Purrple Cat (CC BY 4.0).</sub>

---

## Features

- **Isolated per-speaker capture:** subscribes to each participant's Discord audio stream independently using native DAVE End-to-End Encryption (`@discordjs/voice` + `@snazzah/davey`).
- **Built for non-technical users:** double-clickable Windows `.exe` installer and Linux `.AppImage` with zero Node.js, Python, or terminal setup required.
- **Native Discord permissions:** `/record`, `/stop`, and `/status` are restricted to **Server Administrators** by default and managed natively in **Server Settings -> Integrations -> Actually Fahmak**.
- **Flexible transcriber backends:** connect to a hosted URL, launch an external local server folder with one click, or opt in to the built-in public Whisper model.
- **Validated live health monitor:** checks `/health` schema on port `8907` (default) every 15 seconds so unrelated local apps never cause false positives.
- **Compiled bilingual transcript viewer:** renders saved `.md` transcripts with proper Arabic RTL alignment and isolated LTR English spans (`<bdi dir="ltr">`).
- **Polite background resource usage:** caps built-in CPU threads to at most half your cores (max 4) and runs local external servers at below-normal OS priority so games, CAD tools, and Discord stay smooth.

---

## Accuracy (public vs. private model)

> [!IMPORTANT]
> The optional built-in public model uses standard zero-shot `whisper-large-v3-turbo`. Its accuracy on Egyptian Arabic-English code-switching is known to be rough, because standard zero-shot Whisper frequently drops dialect words or mangles Arabic-English switches.
>
> Our private fine-tuned Egyptian-English model is **not publicly released yet**. Downloading the built-in public model is completely optional: skip it if you have access to a hosted URL or the private local server bundle.

Measured on the held-out **ArzEn test set** (1,470 clips, 2.87 h):

| Model | Overall WER | Code-Switched WER | Status |
|---|---:|---:|---|
| Public `whisper-large-v3-turbo` (zero-shot) | **61.31%** | **64.24%** | Optional built-in download |
| Private model (fast variant) | **14.72%** | **13.74%** | Not publicly released yet |
| Private model (best) | **13.37%** | **12.47%** | Not publicly released yet |

Lower WER is better.

---

## Built with

![Electron](https://img.shields.io/badge/Electron-47848F?style=for-the-badge&logo=electron&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js_26-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Discord.js](https://img.shields.io/badge/discord.js-5865F2?style=for-the-badge&logo=discord&logoColor=white)
![Hugging Face](https://img.shields.io/badge/Transformers.js-FFD21E?style=for-the-badge&logo=huggingface&logoColor=black)

---

## Quick start

### 1. Download and install

Grab the latest installer from the **[Releases](https://github.com/AwkAmr/actually-fahmak/releases/latest)** page:

- **Windows:** download `Actually Fahmak Setup <version>.exe` and double-click to install.
- **Linux:** download `Actually Fahmak-<version>.AppImage`, mark it executable (`chmod +x`), and run it.

Everything needed for Discord voice capture and the optional built-in public model is bundled inside the installer.

### 2. Create and invite your Discord bot

1. Open the **[Discord Developer Portal](https://discord.com/developers/applications)** and click **New Application** (name it **Actually Fahmak**).
2. Open **Bot** in the left sidebar:
   - Set **Username** to `Actually Fahmak`.
   - Click **Reset Token** and copy your bot token.
   - No Privileged Gateway Intents are needed.
3. Open **OAuth2 -> URL Generator**:
   - **Scopes:** `bot` and `applications.commands`.
   - **Integration Type:** **Guild Install**.
   - **Bot Permissions:** `View Channels`, `Send Messages`, `Attach Files`, `Connect`, `Speak`.
   - Open the generated invite URL and add the bot to your Discord server.

### 3. Connect and configure permissions

1. Open **Actually Fahmak** -> **Discord bot**, paste your bot token, and click **Save bot settings**.
2. Open **Transcriber**, choose your backend (Remote URL, Local server folder, or Built-in public model), and verify the health indicator turns green.
3. Click **Connect bot** in the top bar.
4. *(Optional)* To let non-admin roles or specific teammates run commands, open Discord -> **Server Settings -> Integrations -> Actually Fahmak** and add the roles, users, or channels you trust.

---

## Slash commands

| Command | Options | Behavior |
|---|---|---|
| `/record` | `model` (`large` default, `turbo`), `mode` (`fused` default, `whisper`, `artst`), `live` (`False` default, `True`) | Joins your current voice channel and records isolated per-speaker turns. When `live: True`, posts each finished turn in the text channel as speakers pause. |
| `/stop` | None | Leaves the voice channel, transcribes all turns chronologically, saves `<timestamp>_<channel>.md` locally, and uploads the `.md` file to Discord. |
| `/status` | None | Shows active recording state and transcriber server health (ephemeral reply). |

All commands are guild-only and restricted to **Server Administrators** by default.

---

## Transcriber modes

1. **Remote or running URL:** point to any hosted or locally running HTTP server (default `http://127.0.0.1:8907`).
2. **Local server folder:** pick an external server folder on your PC and start/stop it from the app. Automatically detects `start.bat` (Windows), `start.sh` (Linux/macOS), or `.venv` with `uvicorn`, and runs the child process at below-normal OS priority.
3. **Built-in public model (optional download):** downloads standard open-source `whisper-large-v3-turbo` (~800 MB) on demand and runs locally on CPU via ONNX Runtime with zero Python or FFmpeg setup. Can be removed anytime from the **Transcriber** tab.

<details>
  <summary>Custom HTTP transcriber API contract</summary>

Any external server implementing these two endpoints works with **Actually Fahmak**:

- `GET /health` -> HTTP `200` JSON containing `{"whisper_variants": ["large", "turbo"], "mock": false}`.
- `POST /transcribe` -> multipart form fields `file` (WAV audio), `models` (`fused` | `whisper` | `artst`), `whisper_variant` (`large` | `turbo`), `live` (`false`). Returns newline-delimited JSON lines:
  ```json
  {"model": "fused", "text": "...", "confidence": 0.94, "error": null, "note": null}
  ```

</details>

---

## Development

### Run from source

Requires Node.js 22+ (tested on Node.js 26 LTS):

```bash
git clone https://github.com/AwkAmr/actually-fahmak.git
cd actually-fahmak
npm install
npm start
```

Headless terminal mode (using `.env` without the desktop window):

```bash
cp .env.example .env
# Set DISCORD_BOT_TOKEN and ASR_API_URL in .env
npm run bot
```

### Tests and voice diagnostics

```bash
npm test            # 23 unit tests (audio DSP, HTTP client, RTL Markdown, config, packaging)
npm run check-voice # verifies @discordjs/voice, @snazzah/davey, opusscript, libsodium, and FFmpeg
```

### Packaging installers

Native `.node` addons (`@snazzah/davey`, `onnxruntime-node`) are OS-specific, so build each target on its matching OS (or push a `v*` tag to trigger [`.github/workflows/release.yml`](.github/workflows/release.yml)):

```bash
# Run on Windows -> dist/Actually Fahmak Setup <version>.exe
npm run dist:win

# Run on Linux -> dist/Actually Fahmak-<version>.AppImage
npm run dist:linux
```

---

## Contributing

- Branch off `dev` using `feat/<slug>`, `fix/<slug>`, `docs/<slug>`, `test/<slug>`, or `chore/<slug>` and open a pull request into `dev`.
- Use conventional commits (`type(scope): short description`, lowercase, imperative, no trailing period).
- Run `npm test` before opening a pull request.
- Never commit `.env`, Discord tokens, `transcripts/`, or `dist/`.

---

## License

Licensed under the [MIT License](LICENSE).
