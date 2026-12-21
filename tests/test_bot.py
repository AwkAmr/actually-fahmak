"""Unit tests for per-speaker turn chunking, NDJSON parsing, and transcript formatting."""

from __future__ import annotations

import io
import wave
from datetime import datetime

import pytest

from bot.asr_client import ASRError, parse_ndjson_response
from bot.audio_turns import DISCORD_BYTES_PER_SEC, TurnBuffer, pcm48k_stereo_to_wav16k_mono
from bot.transcript import TranscriptLine, build_discord_preview, format_markdown, format_timestamp


def _silence_pcm(seconds: float) -> bytes:
    return b"\x00" * int(round(seconds * DISCORD_BYTES_PER_SEC))


def test_turn_buffer_splits_on_silence_and_orders_chronologically():
    buf = TurnBuffer(silence_gap_sec=1.0, max_turn_sec=25.0, min_turn_sec=0.5)

    # Speaker 1 speaks from t=1.0 to t=2.0
    buf.add_packet(101, _silence_pcm(0.5), 1.0)
    buf.add_packet(101, _silence_pcm(0.5), 1.5)

    # Speaker 2 speaks from t=2.2 to t=3.2
    buf.add_packet(202, _silence_pcm(0.6), 2.2)
    buf.add_packet(202, _silence_pcm(0.6), 2.8)

    # Speaker 1 speaks again after a 2.5s gap -> new turn
    buf.add_packet(101, _silence_pcm(0.6), 4.0)

    # Speaker 3 makes a tiny 0.1s noise -> filtered out (< min_turn_sec)
    buf.add_packet(303, _silence_pcm(0.1), 5.0)

    turns = buf.finalize()
    assert len(turns) == 3
    assert [t.user_id for t in turns] == [101, 202, 101]
    assert turns[0].start_sec == pytest.approx(1.0)
    assert turns[1].start_sec == pytest.approx(2.2)
    assert turns[2].start_sec == pytest.approx(4.0)


def test_turn_buffer_splits_on_max_duration():
    buf = TurnBuffer(silence_gap_sec=2.0, max_turn_sec=2.0, min_turn_sec=0.5)
    for step in range(5):
        buf.add_packet(101, _silence_pcm(1.0), float(step))

    turns = buf.finalize()
    assert len(turns) == 3
    assert [round(t.duration_sec, 1) for t in turns] == [2.0, 2.0, 1.0]


def test_turn_buffer_drain_completed_flushes_silent_users_only():
    buf = TurnBuffer(silence_gap_sec=1.2, max_turn_sec=25.0, min_turn_sec=0.5)
    buf.add_packet(101, _silence_pcm(0.8), 1.0)  # silent since t=1.0
    buf.add_packet(202, _silence_pcm(0.8), 2.0)  # still speaking at t=2.0

    # At t=2.3, user 101 has been silent 1.3s (>=1.2s) -> drained; user 202 silent 0.3s -> kept active
    drained = buf.drain_completed(now_sec=2.3)
    assert [t.user_id for t in drained] == [101]

    # Draining again immediately returns nothing
    assert buf.drain_completed(now_sec=2.4) == []

    # Finalize returns only the remaining user 202 (no duplicates)
    rest = buf.finalize()
    assert [t.user_id for t in rest] == [202]


def test_pcm48k_stereo_to_wav16k_mono_header_and_length():
    wav_bytes = pcm48k_stereo_to_wav16k_mono(_silence_pcm(1.0))
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == 16_000
        assert wf.getnframes() == 16_000


def test_parse_ndjson_prefers_fused_and_handles_arabic():
    body = (
        '{"model": "artst", "text": "هنراجع البروجكت", "confidence": null}\n'
        '{"model": "whisper", "text": "هنراجع الـ project", "confidence": 0.91}\n'
        '{"model": "fused", "text": "هنراجع الـ project الجاي", "confidence": 0.93, "note": "rescore"}\n'
    )
    res = parse_ndjson_response(body, preferred_model="fused")
    assert res.model == "fused"
    assert res.text == "هنراجع الـ project الجاي"
    assert res.confidence == pytest.approx(0.93)


def test_parse_ndjson_raises_when_all_models_error():
    body = '{"model": "fused", "error": "Fusion failed."}\n'
    with pytest.raises(ASRError, match="Fusion failed"):
        parse_ndjson_response(body)


def test_transcript_markdown_and_preview():
    lines = [
        TranscriptLine(12.0, 18.0, "Amr", "هنراجع الـ deployment النهاردة"),
        TranscriptLine(75.0, 82.0, "Seif", "تمام خلصت الـ API test"),
    ]
    md = format_markdown(
        channel_name="standup",
        started_at=datetime(2026, 12, 21, 14, 0),
        lines=lines,
        models="fused",
        whisper_variant="large",
        duration_sec=120.0,
    )
    assert "# Meeting Transcript — #standup" in md
    assert "`[00:12]` **Amr:** هنراجع الـ deployment النهاردة" in md
    assert "`[01:15]` **Seif:** تمام خلصت الـ API test" in md
    assert format_timestamp(3661) == "01:01:01"

    preview = build_discord_preview(lines, max_chars=60)
    assert "(+1 more turns" in preview
