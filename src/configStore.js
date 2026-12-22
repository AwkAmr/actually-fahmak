/**
 * Persistent user configuration store for Actually Fahmak.
 * Saves settings to a local JSON file (with .env defaults as fallback) and lists saved transcripts.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function defaultConfigPath() {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "actually-fahmak", "config.json");
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "actually-fahmak", "config.json");
}

export const DEFAULT_LOCAL_PORT = 8907;

export function buildDefaultConfig(env = process.env, fallbackTranscriptsDir = null) {
  const defaultTranscripts =
    env.TRANSCRIPTS_DIR || fallbackTranscriptsDir || path.join(os.homedir(), "ActuallyFahmak-Transcripts");
  return {
    discordBotToken: (env.DISCORD_BOT_TOKEN || "").trim(),
    asrMode: "remote", // "builtin" | "remote" | "local"
    remoteAsrUrl: (env.ASR_API_URL || `http://127.0.0.1:${DEFAULT_LOCAL_PORT}`).replace(/\/+$/, ""),
    localServerDir: "",
    localServerCommand: "",
    localPort: DEFAULT_LOCAL_PORT,
    defaultWhisperVariant: env.DEFAULT_WHISPER_VARIANT || "large",
    defaultModels: env.DEFAULT_MODELS || "fused",
    silenceGapSeconds: Number(env.SILENCE_GAP_SECONDS || "1.2"),
    transcriptsDir: path.resolve(defaultTranscripts),
    saveDebugAudio: ["1", "true", "yes"].includes(
      (env.SAVE_DEBUG_AUDIO || "false").toLowerCase()
    ),
    minimizeOnClose: false,
  };
}

export function getActiveAsrUrl(config) {
  if (config.asrMode === "builtin") {
    return "builtin://whisper-large-v3-turbo";
  }
  if (config.asrMode === "local") {
    const port = Number(config.localPort) || DEFAULT_LOCAL_PORT;
    return `http://127.0.0.1:${port}`;
  }
  return String(config.remoteAsrUrl || `http://127.0.0.1:${DEFAULT_LOCAL_PORT}`).trim().replace(/\/+$/, "");
}

export class ConfigStore {
  constructor(filePath = defaultConfigPath(), options = {}) {
    this.filePath = path.resolve(filePath);
    this.env = options.env || process.env;
    this.fallbackTranscriptsDir = options.fallbackTranscriptsDir || null;
  }

  async load() {
    const defaults = buildDefaultConfig(this.env, this.fallbackTranscriptsDir);
    try {
      const raw = await fs.readFile(this.filePath, "utf-8");
      const parsed = JSON.parse(raw);
      return this._sanitize({ ...defaults, ...parsed }, defaults);
    } catch {
      return defaults;
    }
  }

  async save(partial) {
    const current = await this.load();
    const defaults = buildDefaultConfig(this.env, this.fallbackTranscriptsDir);
    const next = this._sanitize({ ...current, ...partial }, defaults);
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, `${JSON.stringify(next, null, 2)}\n`, "utf-8");
    return next;
  }

  _sanitize(cfg, defaults) {
    const asrMode = ["builtin", "local", "remote"].includes(cfg.asrMode) ? cfg.asrMode : "remote";
    const localPort = Math.min(65535, Math.max(1024, Number(cfg.localPort) || DEFAULT_LOCAL_PORT));
    const silenceGapSeconds = Math.min(10, Math.max(0.3, Number(cfg.silenceGapSeconds) || 1.2));
    const defaultWhisperVariant = cfg.defaultWhisperVariant === "turbo" ? "turbo" : "large";
    const defaultModels = ["fused", "whisper", "artst"].includes(cfg.defaultModels)
      ? cfg.defaultModels
      : "fused";

    return {
      discordBotToken: String(cfg.discordBotToken ?? "").trim(),
      asrMode,
      remoteAsrUrl: String(cfg.remoteAsrUrl || defaults.remoteAsrUrl)
        .trim()
        .replace(/\/+$/, ""),
      localServerDir: String(cfg.localServerDir ?? "").trim(),
      localServerCommand: String(cfg.localServerCommand ?? "").trim(),
      localPort,
      defaultWhisperVariant,
      defaultModels,
      silenceGapSeconds,
      transcriptsDir: path.resolve(String(cfg.transcriptsDir || defaults.transcriptsDir)),
      saveDebugAudio: Boolean(cfg.saveDebugAudio),
      minimizeOnClose: Boolean(cfg.minimizeOnClose),
    };
  }
}

/**
 * List recent Markdown transcripts in transcriptsDir, newest first.
 */
export async function listTranscripts(transcriptsDir, limit = 30) {
  try {
    const entries = await fs.readdir(transcriptsDir, { withFileTypes: true });
    const mdFiles = entries.filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md"));
    const items = await Promise.all(
      mdFiles.map(async (entry) => {
        const fullPath = path.join(transcriptsDir, entry.name);
        const stat = await fs.stat(fullPath);
        return {
          filename: entry.name,
          path: fullPath,
          sizeBytes: stat.size,
          updatedAt: stat.mtime.toISOString(),
          mtimeMs: stat.mtimeMs,
        };
      })
    );
    return items
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, limit)
      .map(({ mtimeMs, ...rest }) => rest);
  } catch {
    return [];
  }
}
