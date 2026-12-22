/**
 * CLI entry point for Actually Fahmak.
 * Loads .env configuration and runs the Discord bot in headless terminal mode.
 */

import "dotenv/config";
import { ActuallyFahmakBot } from "./bot.js";

const bot = new ActuallyFahmakBot({
  token: process.env.DISCORD_BOT_TOKEN,
  asrApiUrl: process.env.ASR_API_URL || "http://127.0.0.1:8907",
  defaultWhisperVariant: process.env.DEFAULT_WHISPER_VARIANT || "large",
  defaultModels: process.env.DEFAULT_MODELS || "fused",
  silenceGapSeconds: Number(process.env.SILENCE_GAP_SECONDS || "1.2"),
  maxTurnSeconds: Number(process.env.MAX_TURN_SECONDS || "25.0"),
  minTurnSeconds: Number(process.env.MIN_TURN_SECONDS || "0.5"),
  transcriptsDir: process.env.TRANSCRIPTS_DIR || "transcripts",
  saveDebugAudio: ["1", "true", "yes"].includes(
    (process.env.SAVE_DEBUG_AUDIO || "false").toLowerCase()
  ),
});

bot.on("log", ({ level, source, message }) => {
  const line = `[${source}] ${message}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
});

async function shutdown() {
  await bot.stop();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

bot.start().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
