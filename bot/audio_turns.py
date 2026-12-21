"""Per-speaker voice turn segmentation and Discord PCM -> 16 kHz mono WAV conversion."""

from __future__ import annotations

import array
import io
import logging
import time
import wave
from dataclasses import dataclass, field

log = logging.getLogger("egyptian-english-cs-discord-asr-bot.audio")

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

    def to_wav(self) -> bytes:
        return pcm48k_stereo_to_wav(self.pcm)

    def to_wav_16k_mono(self) -> bytes:
        return pcm48k_stereo_to_wav16k_mono(self.pcm)


def pcm48k_stereo_to_wav(pcm: bytes) -> bytes:
    """Wrap raw Discord 48 kHz stereo 16-bit PCM in a standard WAV header for ffmpeg resampling."""
    usable = len(pcm) - (len(pcm) % (DISCORD_CHANNELS * DISCORD_SAMPLE_WIDTH))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(DISCORD_CHANNELS)
        wf.setsampwidth(DISCORD_SAMPLE_WIDTH)
        wf.setframerate(DISCORD_SAMPLE_RATE)
        wf.writeframes(pcm[:usable])
    return buf.getvalue()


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
    client=None,
):
    """Create a py-cord 2.8 Sink backed by TurnBuffer (lazy-imports discord so core logic is testable)."""
    import discord

    class TurnSink(discord.sinks.Sink):
        __sink_listeners__: tuple = ()

        def __init__(self) -> None:
            super().__init__()
            self.vc = client
            self.root = self
            self.started_at = time.monotonic()
            self._seen_users: set[int] = set()
            self.stats: dict[str, int] = {
                "rtp_in": 0,
                "dave_ok": 0,
                "dave_err": 0,
                "pcm_packets": 0,
            }
            self.buffer = TurnBuffer(
                silence_gap_sec=silence_gap_sec,
                max_turn_sec=max_turn_sec,
                min_turn_sec=min_turn_sec,
            )

        def is_opus(self) -> bool:
            return False

        def walk_children(self, *, with_self: bool = False):
            return [self] if with_self else []

        def write(self, data, user) -> None:
            # py-cord 2.8 passes VoiceData (with .pcm) and Member/User/Object (with .id).
            pcm = getattr(data, "pcm", data)
            if not pcm or not isinstance(pcm, (bytes, bytearray)):
                return
            uid = getattr(user, "id", user)
            if uid is None:
                return
            uid_int = int(uid)
            self.stats["pcm_packets"] += 1
            if uid_int not in self._seen_users:
                self._seen_users.add(uid_int)
                log.info("Receiving decoded audio from user_id=%d", uid_int)
            now = time.monotonic() - self.started_at
            self.buffer.add_packet(uid_int, bytes(pcm), now)

        def format_audio(self, audio) -> None:
            return

        def cleanup(self) -> None:
            self.finished = True

    return TurnSink()


def prime_voice_receive(vc) -> None:
    """Send 5 Opus silence frames so Discord opens incoming UDP voice routing to the bot."""
    try:
        for _ in range(5):
            vc.send_audio_packet(b"\xf8\xff\xfe", encode=False)
        log.info("Sent initial Opus silence frames to prime Discord voice receive")
    except Exception as exc:
        log.warning("Could not send initial silence frames: %s", exc)


def attach_dave_decryption(vc, sink=None) -> None:
    """Replace py-cord 2.8's buggy AEAD + DAVE decrypt_rtp and guard Opus decode errors.

    py-cord 2.8.1 has two bugs in PacketDecryptor:
      1. _decrypt_rtp_aead_xchacha20_poly1305_rtpsize hardcodes `return result[8:]`
         instead of slicing by the actual RTP header extension `offset`.
      2. decrypt_rtp strips the extension AFTER dave.decrypt and returns None if
         dave is not ready or SSRC is unmapped.
    """
    import davey
    from discord.opus import OpusError, PacketDecoder
    from discord.voice.receive.reader import OPUS_SILENCE

    reader = getattr(vc, "_reader", None)
    if reader is None:
        return

    # Ensure py-cord's SocketReader is running (workaround for start_paused bug).
    conn = getattr(vc, "_connection", None)
    socket_reader = getattr(conn, "_socket_reader", None) if conn is not None else None
    if socket_reader is not None and socket_reader.is_paused():
        socket_reader.resume(force=True)

    decryptor = reader.decryptor
    stats = getattr(sink, "stats", None)
    dave_logged = False

    def fixed_decrypt_rtp(packet) -> bytes:
        nonlocal dave_logged
        if stats is not None:
            stats["rtp_in"] += 1

        state = vc._connection
        dave = getattr(state, "dave_session", None)

        if decryptor.mode == "aead_xchacha20_poly1305_rtpsize":
            packet.adjust_rtpsize()
            nonce = packet.nonce + b"\x00" * 20
            result = decryptor.box.decrypt(
                packet.decrypted_data or packet.data,
                bytes(packet.header),
                nonce,
            )
            if packet.extended:
                offset = packet.update_extended_header(result)
                payload = result[offset:]
            else:
                payload = result
        else:
            raw_payload = decryptor._decryptor_rtp(packet)
            if packet.extended:
                offset = packet.update_extended_header(raw_payload)
                payload = raw_payload[offset:]
            else:
                payload = raw_payload

        if not payload or payload == OPUS_SILENCE:
            return OPUS_SILENCE

        if dave is not None and dave.ready:
            ssrc_map = getattr(state, "ssrc_user_map", {}) or {}
            uid = ssrc_map.get(packet.ssrc)
            if uid is None:
                uid = getattr(vc, "_ssrc_to_id", {}).get(packet.ssrc)
            if uid is None:
                # Wait until Discord sends the Speaking/SSRC mapping instead of passing encrypted bytes to Opus.
                return OPUS_SILENCE
            try:
                payload = dave.decrypt(int(uid), davey.MediaType.audio, payload)
                if stats is not None:
                    stats["dave_ok"] += 1
                if not dave_logged:
                    dave_logged = True
                    log.info("DAVE E2EE voice decryption active (user_id=%d)", int(uid))
            except Exception as exc:
                if stats is not None:
                    stats["dave_err"] += 1
                if not dave.can_passthrough(int(uid)):
                    log.debug("Undecryptable DAVE packet for user_id=%s: %s", uid, exc)
                    return OPUS_SILENCE

        return payload

    decryptor.decrypt_rtp = fixed_decrypt_rtp

    # Replace PacketDecoder._decode_packet so:
    # 1. py-cord 2.8's buggy post-decode `dave.decrypt(..., pcm)` block NEVER corrupts decoded PCM.
    # 2. A single bad Opus frame returns empty bytes instead of crashing PacketRouter.
    if not getattr(PacketDecoder._decode_packet, "_csasr_fixed", False):

        def fixed_decode_packet(self, packet):
            assert self._decoder is not None
            try:
                if packet:
                    pcm = self._decoder.decode(packet.decrypted_data, fec=False)
                else:
                    next_packet = self._buffer.peek_next()
                    if next_packet is not None:
                        pcm = self._decoder.decode(next_packet.decrypted_data, fec=True)
                    else:
                        pcm = self._decoder.decode(None, fec=False)
                return packet, pcm
            except OpusError as exc:
                log.debug("Ignoring corrupted Opus frame (ssrc=%s): %s", self.ssrc, exc)
                return packet, b""

        fixed_decode_packet._csasr_fixed = True  # type: ignore[attr-defined]
        PacketDecoder._decode_packet = fixed_decode_packet  # type: ignore[method-assign]
