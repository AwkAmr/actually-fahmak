/**
 * HTTP client for the local Arabic-English code-switching FastAPI ASR server.
 */

export class ASRError extends Error {
  constructor(message) {
    super(message);
    this.name = "ASRError";
  }
}

/**
 * Parse newline-delimited JSON returned by POST /transcribe.
 * @param {string} body
 * @param {string} preferredModel
 * @returns {{ text: string, model: string, confidence: number | null, note: string | null }}
 */
export function parseNdjsonResponse(body, preferredModel = "fused") {
  const results = new Map();
  const errors = [];

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const payload = JSON.parse(line);
    const model = payload.model ?? "";
    if (payload.error) {
      errors.push(`${model}: ${payload.error}`);
      continue;
    }
    if (payload.text !== null && payload.text !== undefined) {
      results.set(model, payload);
    }
  }

  for (const key of [preferredModel, "fused", "whisper", "artst"]) {
    if (results.has(key)) {
      const item = results.get(key);
      return {
        text: String(item.text).trim(),
        model: key,
        confidence: item.confidence ?? null,
        note: item.note ?? null,
      };
    }
  }

  if (errors.length > 0) {
    throw new ASRError(errors.join("; "));
  }
  throw new ASRError("ASR server returned no transcript lines.");
}

export class ASRClient {
  constructor(baseUrl = "http://127.0.0.1:8907", timeoutMs = 180_000) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
  }

  async health() {
    const resp = await fetch(`${this.baseUrl}/health`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) {
      throw new ASRError(`Health check failed: HTTP ${resp.status}`);
    }
    return resp.json();
  }

  async transcribeWav(
    wavBuffer,
    { models = "fused", whisperVariant = "large", filename = "turn.wav" } = {}
  ) {
    const form = new FormData();
    form.append("file", new Blob([wavBuffer], { type: "audio/wav" }), filename);
    form.append("models", models);
    form.append("live", "false");
    form.append("whisper_variant", whisperVariant);

    const resp = await fetch(`${this.baseUrl}/transcribe`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const text = await resp.text();
    if (!resp.ok) {
      throw new ASRError(`HTTP ${resp.status}: ${text.slice(0, 300)}`);
    }
    return parseNdjsonResponse(text, models);
  }
}
