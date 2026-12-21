"""Async HTTP client for the local Arabic-English code-switching FastAPI ASR server."""

from __future__ import annotations

import json
from dataclasses import dataclass

import httpx


@dataclass
class ASRResponse:
    text: str
    model: str
    confidence: float | None = None
    note: str | None = None


class ASRError(RuntimeError):
    """Raised when the local ASR server fails or returns an error."""


def parse_ndjson_response(body: str, preferred_model: str = "fused") -> ASRResponse:
    """Parse newline-delimited JSON returned by POST /transcribe."""
    results: dict[str, dict] = {}
    errors: list[str] = []

    for raw_line in body.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        payload = json.loads(line)
        model = payload.get("model", "")
        if payload.get("error"):
            errors.append(f"{model}: {payload['error']}")
            continue
        if payload.get("text") is not None:
            results[model] = payload

    for key in (preferred_model, "fused", "whisper", "artst"):
        if key in results:
            item = results[key]
            return ASRResponse(
                text=str(item["text"]).strip(),
                model=key,
                confidence=item.get("confidence"),
                note=item.get("note"),
            )

    if errors:
        raise ASRError("; ".join(errors))
    raise ASRError("ASR server returned no transcript lines.")


class ASRClient:
    """Thin async client for GET /health and POST /transcribe."""

    def __init__(self, base_url: str = "http://127.0.0.1:8000", timeout_sec: float = 180.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout_sec = timeout_sec

    async def health(self) -> dict:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(f"{self.base_url}/health")
            resp.raise_for_status()
            return resp.json()

    async def transcribe_wav(
        self,
        wav_bytes: bytes,
        models: str = "fused",
        whisper_variant: str = "large",
        filename: str = "turn.wav",
    ) -> ASRResponse:
        files = {"file": (filename, wav_bytes, "audio/wav")}
        data = {
            "models": models,
            "live": "false",
            "whisper_variant": whisper_variant,
        }
        async with httpx.AsyncClient(timeout=self.timeout_sec) as client:
            resp = await client.post(f"{self.base_url}/transcribe", files=files, data=data)
            if resp.status_code >= 400:
                raise ASRError(f"HTTP {resp.status_code}: {resp.text[:300]}")
            return parse_ndjson_response(resp.text, preferred_model=models)
