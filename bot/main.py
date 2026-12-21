"""Discord bot entry point: /record, /stop, and /status slash commands."""

import asyncio
import logging
import os
import re
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

import discord
from dotenv import load_dotenv

from bot.asr_client import ASRClient, ASRError
from bot.audio_turns import Turn, attach_dave_decryption, create_turn_sink, prime_voice_receive
from bot.transcript import TranscriptLine, build_discord_preview, format_markdown, format_timestamp

load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
log = logging.getLogger("egyptian-english-cs-discord-asr-bot")

ASR_API_URL = os.getenv("ASR_API_URL", "http://127.0.0.1:8000")
DEFAULT_WHISPER_VARIANT = os.getenv("DEFAULT_WHISPER_VARIANT", "large")
DEFAULT_MODELS = os.getenv("DEFAULT_MODELS", "fused")
SILENCE_GAP_SECONDS = float(os.getenv("SILENCE_GAP_SECONDS", "1.2"))
MAX_TURN_SECONDS = float(os.getenv("MAX_TURN_SECONDS", "25.0"))
MIN_TURN_SECONDS = float(os.getenv("MIN_TURN_SECONDS", "0.5"))
TRANSCRIPTS_DIR = Path(os.getenv("TRANSCRIPTS_DIR", "transcripts"))
SAVE_DEBUG_AUDIO = os.getenv("SAVE_DEBUG_AUDIO", "true").lower() in ("1", "true", "yes")


@dataclass
class RecordingSession:
    guild_id: int
    voice_client: discord.VoiceClient
    text_channel: discord.abc.Messageable
    voice_channel_name: str
    sink: object
    started_at: datetime
    started_mono: float
    models: str
    whisper_variant: str
    live: bool
    done_event: asyncio.Event
    stop_live: asyncio.Event = field(default_factory=asyncio.Event)
    live_task: asyncio.Task | None = None
    lines: list[TranscriptLine] = field(default_factory=list)
    failed_turns: int = 0
    speaker_cache: dict[int, str] = field(default_factory=dict)
    turn_counter: int = 0


intents = discord.Intents.default()
intents.guilds = True
intents.voice_states = True

bot = discord.Bot(intents=intents)
asr_client = ASRClient(base_url=ASR_API_URL)
sessions: dict[int, RecordingSession] = {}


def _safe_slug(name: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", name).strip("-").lower()
    return slug or "meeting"


async def _resolve_speaker(guild: discord.Guild, user_id: int) -> str:
    member = guild.get_member(user_id)
    if member is not None:
        return member.display_name
    try:
        user = await bot.fetch_user(user_id)
        return user.display_name
    except Exception:
        return f"User-{user_id}"


async def _on_recording_finished(sink, session: RecordingSession, *args) -> None:
    session.done_event.set()


@bot.event
async def on_ready() -> None:
    log.info("Logged in as %s (id=%s)", bot.user, bot.user.id if bot.user else "?")
    log.info("ASR server configured at %s", ASR_API_URL)


async def _transcribe_turn(
    session: RecordingSession,
    guild: discord.Guild,
    turn: Turn,
) -> TranscriptLine | None:
    if turn.user_id not in session.speaker_cache:
        session.speaker_cache[turn.user_id] = await _resolve_speaker(guild, turn.user_id)
    speaker = session.speaker_cache[turn.user_id]
    session.turn_counter += 1
    idx = session.turn_counter

    wav_bytes = await asyncio.to_thread(turn.to_wav)
    if SAVE_DEBUG_AUDIO:
        TRANSCRIPTS_DIR.mkdir(parents=True, exist_ok=True)
        debug_wav = TRANSCRIPTS_DIR / f"debug_turn_{idx:04d}.wav"
        debug_wav.write_bytes(wav_bytes)
        log.info(
            "Saved %s (%.2fs, %d bytes, speaker=%s)",
            debug_wav,
            turn.duration_sec,
            len(wav_bytes),
            speaker,
        )
    try:
        res = await asr_client.transcribe_wav(
            wav_bytes=wav_bytes,
            models=session.models,
            whisper_variant=session.whisper_variant,
            filename=f"turn_{idx:04d}.wav",
        )
        if res.text:
            line = TranscriptLine(
                start_sec=turn.start_sec,
                end_sec=turn.end_sec,
                speaker=speaker,
                text=res.text,
            )
            session.lines.append(line)
            return line
    except ASRError as exc:
        session.failed_turns += 1
        log.error("Turn %d (%s) failed: %s", idx, speaker, exc)
    except Exception as exc:
        session.failed_turns += 1
        log.exception("Unexpected error on turn %d (%s): %s", idx, speaker, exc)
    return None


async def _live_worker(session: RecordingSession, guild: discord.Guild) -> None:
    """Transcribe finished turns as speakers pause and post them live in Discord."""
    while not session.stop_live.is_set():
        now_sec = time.monotonic() - session.sink.started_at
        ready = session.sink.buffer.drain_completed(now_sec)
        for turn in ready:
            line = await _transcribe_turn(session, guild, turn)
            if line is not None:
                msg = f"`[{format_timestamp(line.start_sec)}]` **{line.speaker}:** {line.text}"
                try:
                    await session.text_channel.send(msg[:2000])
                except Exception as exc:
                    log.warning("Failed to post live transcript line: %s", exc)
        try:
            await asyncio.wait_for(session.stop_live.wait(), timeout=0.6)
        except asyncio.TimeoutError:
            pass


@bot.slash_command(
    name="record",
    description="Join your voice channel and record per-speaker turns for transcription.",
)
@discord.option(
    "model",
    str,
    description="Whisper backbone (large = best accuracy, turbo = 3x faster)",
    choices=["large", "turbo"],
    default=DEFAULT_WHISPER_VARIANT,
)
@discord.option(
    "mode",
    str,
    description="ASR fusion mode",
    choices=["fused", "whisper", "artst"],
    default=DEFAULT_MODELS,
)
@discord.option(
    "live",
    bool,
    description="Post each speaker turn live in this text channel as they finish speaking",
    default=False,
)
async def record_cmd(
    ctx: discord.ApplicationContext,
    model: str = DEFAULT_WHISPER_VARIANT,
    mode: str = DEFAULT_MODELS,
    live: bool = False,
) -> None:
    if ctx.guild is None:
        await ctx.respond("This command can only be used inside a server.", ephemeral=True)
        return

    if ctx.guild.id in sessions:
        await ctx.respond("Already recording in this server. Use `/stop` first.", ephemeral=True)
        return

    voice_state = ctx.author.voice if isinstance(ctx.author, discord.Member) else None
    if voice_state is None or voice_state.channel is None:
        await ctx.respond("Join a voice channel first, then run `/record`.", ephemeral=True)
        return

    await ctx.defer()

    try:
        health = await asr_client.health()
    except Exception as exc:
        await ctx.followup.send(
            f"Cannot reach local ASR server at `{ASR_API_URL}` ({exc}). Start it first, then try again."
        )
        return

    available = health.get("whisper_variants") or []
    if available and model not in available and mode != "artst":
        await ctx.followup.send(
            f"Requested model `{model}` is not loaded on the ASR server (loaded: `{available}`)."
        )
        return

    voice_channel = voice_state.channel
    try:
        existing_vc = ctx.guild.voice_client
        if existing_vc is not None:
            if existing_vc.is_connected() and existing_vc.channel == voice_channel:
                vc = existing_vc
            else:
                await existing_vc.disconnect(force=True)
                vc = await voice_channel.connect(timeout=15.0, reconnect=False)
        else:
            vc = await voice_channel.connect(timeout=15.0, reconnect=False)
    except Exception as exc:
        log.exception("Failed to connect to voice channel %s", voice_channel.name)
        await ctx.followup.send(f"Failed to join **{voice_channel.name}**: `{exc}`")
        return

    try:
        sink = create_turn_sink(
            silence_gap_sec=SILENCE_GAP_SECONDS,
            max_turn_sec=MAX_TURN_SECONDS,
            min_turn_sec=MIN_TURN_SECONDS,
            client=vc,
        )
        session = RecordingSession(
            guild_id=ctx.guild.id,
            voice_client=vc,
            text_channel=ctx.channel,
            voice_channel_name=voice_channel.name,
            sink=sink,
            started_at=datetime.now(),
            started_mono=time.monotonic(),
            models=mode,
            whisper_variant=model,
            live=live,
            done_event=asyncio.Event(),
        )

        def _on_done(exc: Exception | None) -> None:
            if exc is not None:
                log.error("Voice recording stopped with error: %s", exc)
            bot.loop.call_soon_threadsafe(session.done_event.set)

        sessions[ctx.guild.id] = session
        vc.start_recording(sink, _on_done)
        attach_dave_decryption(vc, sink)
        prime_voice_receive(vc)
        if live:
            session.live_task = asyncio.create_task(_live_worker(session, ctx.guild))
    except Exception as exc:
        sessions.pop(ctx.guild.id, None)
        log.exception("Failed to start recording")
        if vc.is_connected():
            await vc.disconnect(force=True)
        await ctx.followup.send(f"Failed to start recording: `{exc}`")
        return

    mode_note = "live captions **ON**" if live else "transcribing on `/stop`"
    await ctx.followup.send(
        f"Recording **{voice_channel.name}** (`mode={mode}`, `whisper={model}`, {mode_note}).\n"
        "Run `/stop` when the meeting ends to save and upload the full `.md` transcript."
    )


@bot.slash_command(
    name="stop",
    description="Stop recording, transcribe all speaker turns, and post the transcript.",
)
async def stop_cmd(ctx: discord.ApplicationContext) -> None:
    if ctx.guild is None:
        await ctx.respond("This command can only be used inside a server.", ephemeral=True)
        return

    session = sessions.pop(ctx.guild.id, None)
    if session is None:
        await ctx.respond("Not currently recording in this server.", ephemeral=True)
        return

    await ctx.defer()
    duration_sec = time.monotonic() - session.started_mono

    try:
        if session.voice_client.is_recording():
            session.voice_client.stop_recording()
        await asyncio.wait_for(session.done_event.wait(), timeout=3.0)
    except Exception as exc:
        log.warning("Error waiting for recording stop callback: %s", exc)
    finally:
        if session.voice_client.is_connected():
            await session.voice_client.disconnect(force=True)

    if session.live_task is not None:
        session.stop_live.set()
        try:
            await asyncio.wait_for(session.live_task, timeout=180.0)
        except Exception as exc:
            log.warning("Live worker did not finish cleanly: %s", exc)

    turns: list[Turn] = session.sink.buffer.finalize()
    log.info(
        "Stopped recording %s (%.1fs): stats=%s, turns=%d",
        session.voice_channel_name,
        duration_sec,
        getattr(session.sink, "stats", {}),
        len(turns),
    )
    if not turns and not session.lines:
        await ctx.followup.send(
            f"Stopped recording **{session.voice_channel_name}** ({format_timestamp(duration_sec)}), "
            "but no speech turns were captured."
        )
        return

    status_msg = await ctx.followup.send(
        f"Stopped **{session.voice_channel_name}** ({format_timestamp(duration_sec)}). "
        + (
            f"Transcribing **{len(turns)}** remaining speaker turns..."
            if turns
            else "Compiling final transcript..."
        )
    )

    for idx, turn in enumerate(turns, start=1):
        line = await _transcribe_turn(session, ctx.guild, turn)
        if session.live and line is not None:
            msg = f"`[{format_timestamp(line.start_sec)}]` **{line.speaker}:** {line.text}"
            try:
                await session.text_channel.send(msg[:2000])
            except Exception:
                pass

        if idx % 5 == 0 or idx == len(turns):
            try:
                await status_msg.edit(
                    content=(
                        f"Transcribing **{session.voice_channel_name}**: "
                        f"**{idx}/{len(turns)}** turns done"
                        + (f" ({session.failed_turns} failed)" if session.failed_turns else "")
                        + "..."
                    )
                )
            except Exception:
                pass

    lines = sorted(session.lines, key=lambda item: item.start_sec)
    failed = session.failed_turns

    markdown = format_markdown(
        channel_name=session.voice_channel_name,
        started_at=session.started_at,
        lines=lines,
        models=session.models,
        whisper_variant=session.whisper_variant,
        duration_sec=duration_sec,
    )

    TRANSCRIPTS_DIR.mkdir(parents=True, exist_ok=True)
    stamp = session.started_at.strftime("%Y%m%d_%H%M%S")
    out_path = TRANSCRIPTS_DIR / f"{stamp}_{_safe_slug(session.voice_channel_name)}.md"
    out_path.write_text(markdown, encoding="utf-8")

    if session.live:
        summary = (
            f"**Full transcript saved — #{session.voice_channel_name}** "
            f"(`{format_timestamp(duration_sec)}`, {len(lines)} turns"
            + (f", {failed} failed" if failed else "")
            + f", `{session.models}/{session.whisper_variant}`)"
        )
    else:
        preview = build_discord_preview(lines)
        summary = (
            f"**Transcript ready — #{session.voice_channel_name}** "
            f"(`{format_timestamp(duration_sec)}`, {len(lines)} turns"
            + (f", {failed} failed" if failed else "")
            + f", `{session.models}/{session.whisper_variant}`)\n\n{preview}"
        )

    await status_msg.edit(content=f"Finished transcribing **{session.voice_channel_name}**.")
    await ctx.channel.send(content=summary[:2000], file=discord.File(str(out_path)))


@bot.slash_command(
    name="status",
    description="Check recording status and local ASR server health.",
)
async def status_cmd(ctx: discord.ApplicationContext) -> None:
    session = sessions.get(ctx.guild.id) if ctx.guild else None
    try:
        health = await asr_client.health()
        asr_line = (
            f"ASR server: **online** (`{ASR_API_URL}`, "
            f"variants: `{health.get('whisper_variants', [])}`, mock: `{health.get('mock')}`)"
        )
    except Exception as exc:
        asr_line = f"ASR server: **offline** (`{ASR_API_URL}` — `{exc}`)"

    if session is None:
        rec_line = "Recording: **idle**"
    else:
        elapsed = format_timestamp(time.monotonic() - session.started_mono)
        turns_so_far = len(session.lines) + session.sink.buffer.turn_count
        live_tag = "live: ON" if session.live else "live: OFF"
        rec_line = (
            f"Recording: **active** in **{session.voice_channel_name}** "
            f"(`{elapsed}`, ~{turns_so_far} turns, `{session.models}/{session.whisper_variant}`, {live_tag})"
        )

    await ctx.respond(f"{rec_line}\n{asr_line}", ephemeral=True)


def main() -> None:
    token = os.getenv("DISCORD_BOT_TOKEN", "").strip()
    if not token or token == "your_bot_token_here":
        raise SystemExit("Set DISCORD_BOT_TOKEN in .env before starting the bot.")
    bot.run(token)


if __name__ == "__main__":
    main()
