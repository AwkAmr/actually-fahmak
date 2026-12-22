/**
 * Optional built-in public transcriber using standard open-source Whisper (ONNX via Transformers.js).
 * Never downloads weights unless the user explicitly installs it in the app.
 */

import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { wavToFloat3216k } from "./audio.js";

export const PUBLIC_MODEL_ID = "onnx-community/whisper-large-v3-turbo";
export const PUBLIC_MODEL_LABEL = "whisper-large-v3-turbo (public)";

/**
 * Cap ONNX Runtime CPU threads to at most half the logical cores (max 4)
 * so transcription never starves Discord, games, or CAD tools.
 */
export function computePoliteThreadCount(cpuCount = os.cpus().length) {
  const count = Math.max(1, Number(cpuCount) || 1);
  return Math.max(1, Math.min(4, Math.floor(count / 2)));
}

export function defaultPublicCacheDir() {
  if (process.platform === "win32") {
    const appData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(appData, "actually-fahmak", "public-model");
  }
  const xdg = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(xdg, "actually-fahmak", "public-model");
}

export class PublicTranscriber extends EventEmitter {
  constructor(cacheDir = defaultPublicCacheDir(), modelId = PUBLIC_MODEL_ID) {
    super();
    this.cacheDir = path.resolve(cacheDir);
    this.modelId = modelId;
    this.markerPath = path.join(this.cacheDir, "installed.json");
    this.pipeline = null;
    this.state = "not_installed"; // "not_installed" | "downloading" | "loading" | "ready" | "error"
    this.progress = 0;
    this.progressFile = "";
    this.lastError = null;
  }

  async init() {
    const installed = await this.isInstalled();
    this.state = installed ? "ready" : "not_installed";
    return this.getStatus();
  }

  async isInstalled() {
    try {
      await fs.access(this.markerPath);
      return true;
    } catch {
      return false;
    }
  }

  getStatus() {
    return {
      modelId: this.modelId,
      label: PUBLIC_MODEL_LABEL,
      cacheDir: this.cacheDir,
      installed: this.state === "ready" || this.state === "loading",
      loaded: Boolean(this.pipeline),
      state: this.state,
      progress: this.progress,
      progressFile: this.progressFile,
      lastError: this.lastError,
    };
  }

  _emitStatus() {
    this.emit("status", this.getStatus());
  }

  _log(level, message) {
    this.emit("log", {
      ts: new Date().toISOString(),
      level,
      source: "public-asr",
      message,
    });
  }

  async _loadPipeline({ allowDownload }) {
    if (this.pipeline) return this.pipeline;

    if (!allowDownload && !(await this.isInstalled())) {
      throw new Error("Public model is not installed. Download it in the Transcriber tab first.");
    }

    await fs.mkdir(this.cacheDir, { recursive: true });
    this.state = allowDownload ? "downloading" : "loading";
    this.lastError = null;
    this._emitStatus();

    try {
      const { env, pipeline } = await import("@huggingface/transformers");
      env.cacheDir = this.cacheDir;
      env.allowLocalModels = true;
      env.allowRemoteModels = allowDownload;

      const threads = computePoliteThreadCount();
      if (env.backends?.onnx?.wasm) {
        env.backends.onnx.wasm.numThreads = threads;
      }

      this._log(
        "info",
        allowDownload
          ? `Downloading public model ${this.modelId} into ${this.cacheDir} (CPU threads=${threads})...`
          : `Loading cached public model ${this.modelId} (CPU threads=${threads})...`
      );

      this.pipeline = await pipeline("automatic-speech-recognition", this.modelId, {
        dtype: "q8",
        device: "cpu",
        session_options: {
          intraOpNumThreads: threads,
          interOpNumThreads: 1,
        },
        progress_callback: (info) => {
          if (typeof info?.progress === "number") {
            this.progress = Math.round(info.progress);
            this.progressFile = info.file || "";
            this._emitStatus();
          }
        },
      });

      await fs.writeFile(
        this.markerPath,
        `${JSON.stringify({ modelId: this.modelId, installedAt: new Date().toISOString() }, null, 2)}\n`,
        "utf-8"
      );

      this.state = "ready";
      this.progress = 100;
      this.progressFile = "";
      this._log("info", `Public model ${this.modelId} is ready.`);
      this._emitStatus();
      return this.pipeline;
    } catch (err) {
      this.pipeline = null;
      this.state = (await this.isInstalled()) ? "ready" : "error";
      this.lastError = err.message || String(err);
      this._log("error", `Public model load failed: ${this.lastError}`);
      this._emitStatus();
      throw err;
    }
  }

  async install() {
    return this._loadPipeline({ allowDownload: true });
  }

  async uninstall() {
    this.pipeline = null;
    await fs.rm(this.cacheDir, { recursive: true, force: true });
    this.state = "not_installed";
    this.progress = 0;
    this.progressFile = "";
    this.lastError = null;
    this._log("info", "Removed public model cache.");
    this._emitStatus();
    return this.getStatus();
  }

  async health() {
    const installed = await this.isInstalled();
    if (!installed) {
      throw new Error("Public model is not installed. Download it in the Transcriber tab.");
    }
    return {
      ok: true,
      whisper_variants: [PUBLIC_MODEL_LABEL],
      mock: false,
      builtin: true,
    };
  }

  async transcribeWav(wavBuffer) {
    const pipe = await this._loadPipeline({ allowDownload: false });
    const audio = wavToFloat3216k(wavBuffer);
    const out = await pipe(audio, {
      task: "transcribe",
      chunk_length_s: 30,
      stride_length_s: 5,
    });
    const text = String(out?.text || "").trim();
    return {
      text,
      model: PUBLIC_MODEL_LABEL,
      confidence: null,
      note: null,
    };
  }
}
