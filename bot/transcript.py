"""Markdown transcript formatting and Discord message chunking."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime


@dataclass
class TranscriptLine:
    start_sec: float
    end_sec: float
    speaker: str
    text: str


def format_timestamp(seconds: float) -> str:
    total = max(0, int(round(seconds)))
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    if hours:
        return f"{hours:02d}:{minutes:02d}:{secs:02d}"
    return f"{minutes:02d}:{secs:02d}"


def format_markdown(
    channel_name: str,
    started_at: datetime,
    lines: list[TranscriptLine],
    models: str,
    whisper_variant: str,
    duration_sec: float,
) -> str:
    speakers = sorted({line.speaker for line in lines})
    header = [
        f"# Meeting Transcript — #{channel_name}",
        "",
        f"- **Date:** {started_at.strftime('%Y-%m-%d %H:%M')}",
        f"- **Duration:** {format_timestamp(duration_sec)}",
        f"- **Speakers ({len(speakers)}):** {', '.join(speakers) if speakers else 'None detected'}",
        f"- **ASR Pipeline:** `{models}` (`whisper_variant={whisper_variant}`)",
        "",
        "## Transcript",
        "",
    ]

    body = [
        f"- `[{format_timestamp(line.start_sec)}]` **{line.speaker}:** {line.text}"
        for line in lines
        if line.text.strip()
    ]
    if not body:
        body = ["_No speech was transcribed._"]

    return "\n".join(header + body) + "\n"


def build_discord_preview(lines: list[TranscriptLine], max_chars: int = 1600) -> str:
    """Build a short preview that safely fits inside a Discord message."""
    if not lines:
        return "_No speech was transcribed._"

    out: list[str] = []
    used = 0
    for line in lines:
        entry = f"`[{format_timestamp(line.start_sec)}]` **{line.speaker}:** {line.text}"
        if used + len(entry) + 1 > max_chars:
            remaining = len(lines) - len(out)
            out.append(f"… _(+{remaining} more turns in the attached `.md` file)_")
            break
        out.append(entry)
        used += len(entry) + 1
    return "\n".join(out)
