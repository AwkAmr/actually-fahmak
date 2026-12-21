"""Per-speaker voice turn segmentation and Discord PCM -> 16 kHz mono WAV conversion."""

from __future__ import annotations

import array
import io
import time
import wave
from dataclasses import dataclass, field

# Discord voice receive delivers 48 kHz, 16-bit signed little-endian stereo PCM
DISCORD_SAMPLE_RATE = 48_000
DISCORD_CHANNELS = 2
DISCORD_SAMPLE_WIDTH = 2  # bytes (int16)
DISCORD_BYTES_PER_SEC = DISCORD_SAMPLE_RATE * DISCORD_CHANNELS * DISCORD_SAMPLE_WIDTH

TARGET_SAMPLE_RATE = 16_000


@dataclass
class Turn:
    """One continuous speech utterance from a single Discord user."""

    user_id: int
    start_sec: float
    end_sec: float
    pcm: bytes

    @property
    def duration_sec(self) -> float:
        return len(self.pcm) / DISCORD_BYTES_PER_SEC

    def to_wav_16k_mono(self) -> bytes:
        return pcm48k_stereo_to_wav16k_mono(self.pcm)


def pcm48k_stereo_to_wav16k_mono(pcm: bytes) -> bytes:
    """Convert 48 kHz stereo 16-bit PCM to 16 kHz mono 16-bit WAV (6x smaller upload).

    Uses simple 3-frame boxcar averaging across stereo pairs, which acts as a basic
    low-pass filter before 3:1 decimation (48 kHz -> 16 kHz) with zero extra dependencies.
    """
    usable = len(pcm) - (len(pcm) % (DISCORD_CHANNELS * DISCORD_SAMPLE_WIDTH * 3))
    samples = array.array("h")
    samples.frombytes(pcm[:usable])

    mono_16k = array.array("h")
    # 3 stereo frames = 6 int16 values -> 1 mono 16 kHz sample
    for i in range(0, len(samples), 6):
        avg = (
            samples[i]
            + samples[i + 1]
            + samples[i + 2]
            + samples[i + 3]
            + samples[i + 4]
            + samples[i + 5]
        ) // 6
        mono_16k.append(avg)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(TARGET_SAMPLE_RATE)
        wf.writeframes(mono_16k.tobytes())
    return buf.getvalue()


@dataclass
class _ActiveTurn:
    user_id: int
    start_sec: float
    last_sec: float
    chunks: list[bytes] = field(default_factory=list)
    total_bytes: int = 0

    @property
    def audio_sec(self) -> float:
        return self.total_bytes / DISCORD_BYTES_PER_SEC


class TurnBuffer:
    """Splits incoming per-user PCM packets into chronologically ordered speech turns."""

    def __init__(
        self,
        silence_gap_sec: float = 1.2,
        max_turn_sec: float = 25.0,
        min_turn_sec: float = 0.5,
    ) -> None:
        self.silence_gap_sec = silence_gap_sec
        self.max_turn_sec = max_turn_sec
        self.min_turn_sec = min_turn_sec
        self._active: dict[int, _ActiveTurn] = {}
        self._completed: list[Turn] = []

    def add_packet(self, user_id: int, pcm: bytes, now_sec: float) -> None:
        if not pcm:
            return
        cur = self._active.get(user_id)
        if cur is not None:
            gap = now_sec - cur.last_sec
            if gap >= self.silence_gap_sec or cur.audio_sec >= self.max_turn_sec:
                self._finish_user(user_id)
                cur = None

        if cur is None:
            cur = _ActiveTurn(user_id=user_id, start_sec=now_sec, last_sec=now_sec)
            self._active[user_id] = cur

        cur.chunks.append(pcm)
        cur.total_bytes += len(pcm)
        cur.last_sec = now_sec

    def _finish_user(self, user_id: int) -> None:
        cur = self._active.pop(user_id, None)
        if cur is None:
            return
        if cur.audio_sec < self.min_turn_sec:
            return
        self._completed.append(
            Turn(
                user_id=cur.user_id,
                start_sec=cur.start_sec,
                end_sec=max(cur.last_sec, cur.start_sec + cur.audio_sec),
                pcm=b"".join(cur.chunks),
            )
        )

    def drain_completed(self, now_sec: float) -> list[Turn]:
        """Flush any active users who have been silent >= silence_gap_sec and pop completed turns."""
        for uid, cur in list(self._active.items()):
            if now_sec - cur.last_sec >= self.silence_gap_sec:
                self._finish_user(uid)
        if not self._completed:
            return []
        ready = sorted(self._completed, key=lambda t: (t.start_sec, t.user_id))
        self._completed.clear()
        return ready

    def finalize(self) -> list[Turn]:
        """Flush all active turns and return remaining turns sorted by start timestamp."""
        for uid in list(self._active.keys()):
            self._finish_user(uid)
        ready = sorted(self._completed, key=lambda t: (t.start_sec, t.user_id))
        self._completed.clear()
        return ready

    @property
    def turn_count(self) -> int:
        active_valid = sum(1 for c in self._active.values() if c.audio_sec >= self.min_turn_sec)
        return len(self._completed) + active_valid


def create_turn_sink(
    silence_gap_sec: float = 1.2,
    max_turn_sec: float = 25.0,
    min_turn_sec: float = 0.5,
):
    """Create a py-cord Sink backed by TurnBuffer (lazy-imports discord so core logic is testable)."""
    import discord

    class TurnSink(discord.sinks.Sink):
        def __init__(self) -> None:
            super().__init__()
            self.started_at = time.monotonic()
            self.buffer = TurnBuffer(
                silence_gap_sec=silence_gap_sec,
                max_turn_sec=max_turn_sec,
                min_turn_sec=min_turn_sec,
            )

        def write(self, data: bytes, user: int) -> None:
            now = time.monotonic() - self.started_at
            self.buffer.add_packet(int(user), data, now)

        def format_audio(self, audio) -> None:
            # Audio is already collected in self.buffer; nothing to post-process per file.
            return

        def cleanup(self) -> None:
            self.finished = True

    return TurnSink()
