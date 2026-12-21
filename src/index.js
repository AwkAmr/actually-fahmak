/**
 * Discord bot entry point: /record, /stop, and /status slash commands.
 * Uses @discordjs/voice + @snazzah/davey for native Discord DAVE E2EE per-speaker audio receive.
 */

import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";

import {
  AttachmentBuilder,
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
} from "discord.js";
import {
  EndBehaviorType,
  VoiceConnectionStatus,
  entersState,
  joinVoiceChannel,
} from "@discordjs/voice";
import prism from "prism-media";

import { ASRClient } from "./asrClient.js";
import { DISCORD_BYTES_PER_SEC, pcmDurationSec, pcmToWav } from "./audio.js";
import { buildDiscordPreview, formatMarkdown, formatTimestamp } from "./transcript.js";

const TOKEN = (process.env.DISCORD_BOT_TOKEN || "").trim();
const ASR_API_URL = process.env.ASR_API_URL || "http://127.0.0.1:8000";
const DEFAULT_WHISPER_VARIANT = process.env.DEFAULT_WHISPER_VARIANT || "large";
const DEFAULT_MODELS = process.env.DEFAULT_MODELS || "fused";
const SILENCE_GAP_MS = Math.round(Number(process.env.SILENCE_GAP_SECONDS || "1.2") * 1000);
const MAX_TURN_SEC = Number(process.env.MAX_TURN_SECONDS || "25.0");
const MIN_TURN_SEC = Number(process.env.MIN_TURN_SECONDS || "0.5");
const TRANSCRIPTS_DIR = path.resolve(process.env.TRANSCRIPTS_DIR || "transcripts");
const SAVE_DEBUG_AUDIO = ["1", "true", "yes"].includes(
  (process.env.SAVE_DEBUG_AUDIO || "false").toLowerCase()
);

const MAX_TURN_BYTES = Math.floor(MAX_TURN_SEC * DISCORD_BYTES_PER_SEC);
const MIN_TURN_BYTES = Math.floor(MIN_TURN_SEC * DISCORD_BYTES_PER_SEC);

const asrClient = new ASRClient(ASR_API_URL);
const sessions = new Map();

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

const commands = [
  new SlashCommandBuilder()
    .setName("record")
    .setDescription("Join your voice channel and record per-speaker turns for transcription.")
    .addStringOption((opt) =>
      opt
        .setName("model")
        .setDescription("Whisper backbone (large = best accuracy, turbo = 3x faster)")
        .addChoices({ name: "large", value: "large" }, { name: "turbo", value: "turbo" })
    )
    .addStringOption((opt) =>
      opt
        .setName("mode")
        .setDescription("ASR fusion mode")
        .addChoices(
          { name: "fused", value: "fused" },
          { name: "whisper", value: "whisper" },
          { name: "artst", value: "artst" }
        )
    )
    .addBooleanOption((opt) =>
      opt
        .setName("live")
        .setDescription("Post each speaker turn live in this text channel as they finish speaking")
    ),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Stop recording, transcribe all speaker turns, and post the transcript."),
  new SlashCommandBuilder()
    .setName("status")
    .setDescription("Check recording status and local ASR server health."),
].map((c) => c.toJSON());

function safeSlug(name) {
  return name.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase() || "meeting";
}

function fileTimestamp(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

async function resolveSpeaker(guild, userId, cache) {
  if (cache.has(userId)) return cache.get(userId);
  let name = `User-${userId}`;
  try {
    const member = guild.members.cache.get(userId) || (await guild.members.fetch(userId));
    if (member) name = member.displayName;
  } catch {
    try {
      const user = await client.users.fetch(userId);
      if (user) name = user.displayName || user.username;
    } catch {
      // Keep fallback name
    }
  }
  cache.set(userId, name);
  return name;
}

async function transcribeTurn(session, turn) {
  const speaker = await resolveSpeaker(session.guild, turn.userId, session.speakerCache);
  session.turnCounter += 1;
  const idx = session.turnCounter;
  const wavBuffer = pcmToWav(turn.pcm);

  if (SAVE_DEBUG_AUDIO) {
    await fs.mkdir(TRANSCRIPTS_DIR, { recursive: true });
    const debugPath = path.join(TRANSCRIPTS_DIR, `debug_turn_${String(idx).padStart(4, "0")}.wav`);
    await fs.writeFile(debugPath, wavBuffer);
    console.log(
      `[audio] Saved ${path.basename(debugPath)} (${pcmDurationSec(turn.pcm.length).toFixed(2)}s, ${wavBuffer.length} bytes, speaker=${speaker})`
    );
  }

  try {
    const res = await asrClient.transcribeWav(wavBuffer, {
      models: session.models,
      whisperVariant: session.whisperVariant,
      filename: `turn_${String(idx).padStart(4, "0")}.wav`,
    });
    if (res.text) {
      const line = {
        startSec: turn.startSec,
        endSec: turn.endSec,
        speaker,
        text: res.text,
      };
      session.lines.push(line);
      return line;
    }
  } catch (err) {
    session.failedTurns += 1;
    console.error(`[asr] Turn ${idx} (${speaker}) failed:`, err.message || err);
  }
  return null;
}

function enqueueTurn(session, turn) {
  if (turn.pcm.length < MIN_TURN_BYTES) {
    return;
  }
  if (session.live) {
    // Chain live transcriptions sequentially so GPU VRAM stays bounded.
    session.liveQueue = session.liveQueue.then(async () => {
      const line = await transcribeTurn(session, turn);
      if (line) {
        const msg = `\`[${formatTimestamp(line.startSec)}]\` **${line.speaker}:** ${line.text}`;
        try {
          await session.textChannel.send(msg.slice(0, 2000));
        } catch (err) {
          console.warn("[discord] Failed to post live line:", err.message || err);
        }
      }
    });
  } else {
    session.pendingTurns.push(turn);
  }
}

function attachVoiceReceiver(session) {
  const { receiver } = session.connection;

  const onSpeakingStart = (userId) => {
    if (session.stopped || session.activeStreams.has(userId)) return;

    const opusStream = receiver.subscribe(userId, {
      end: {
        behavior: EndBehaviorType.AfterSilence,
        duration: SILENCE_GAP_MS,
      },
    });
    const decoder = new prism.opus.Decoder({
      rate: 48_000,
      channels: 2,
      frameSize: 960,
    });

    let turnStartSec = (Date.now() - session.startedMs) / 1000;
    let chunks = [];
    let totalBytes = 0;

    const flush = () => {
      if (totalBytes >= MIN_TURN_BYTES) {
        const pcm = Buffer.concat(chunks);
        const dur = pcmDurationSec(pcm.length);
        enqueueTurn(session, {
          userId,
          startSec: turnStartSec,
          endSec: turnStartSec + dur,
          pcm,
        });
      }
      chunks = [];
      totalBytes = 0;
    };

    session.activeStreams.set(userId, { opusStream, decoder, flush });
    if (!session.seenUsers.has(userId)) {
      session.seenUsers.add(userId);
      console.log(`[voice] Receiving DAVE-decrypted audio from user_id=${userId}`);
    }

    decoder.on("data", (chunk) => {
      if (totalBytes === 0) {
        turnStartSec = (Date.now() - session.startedMs) / 1000;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;
      if (totalBytes >= MAX_TURN_BYTES) {
        flush();
      }
    });

    const cleanup = () => {
      flush();
      session.activeStreams.delete(userId);
    };

    opusStream.on("error", (err) => {
      console.warn(`[voice] Opus stream error for ${userId}:`, err.message || err);
      cleanup();
    });
    decoder.on("error", (err) => {
      console.warn(`[voice] Opus decoder error for ${userId}:`, err.message || err);
      cleanup();
    });
    decoder.on("end", cleanup);
    decoder.on("close", cleanup);

    opusStream.pipe(decoder);
  };

  session.onSpeakingStart = onSpeakingStart;
  receiver.speaking.on("start", onSpeakingStart);
}

async function handleRecord(interaction) {
  if (!interaction.guild) {
    await interaction.reply({ content: "Use this command inside a server.", ephemeral: true });
    return;
  }
  if (sessions.has(interaction.guildId)) {
    await interaction.reply({ content: "Already recording. Run `/stop` first.", ephemeral: true });
    return;
  }

  const voiceChannel = interaction.member?.voice?.channel;
  if (!voiceChannel) {
    await interaction.reply({
      content: "Join a voice channel first, then run `/record`.",
      ephemeral: true,
    });
    return;
  }

  const model = interaction.options.getString("model") || DEFAULT_WHISPER_VARIANT;
  const mode = interaction.options.getString("mode") || DEFAULT_MODELS;
  const live = interaction.options.getBoolean("live") ?? false;

  await interaction.deferReply();

  let health;
  try {
    health = await asrClient.health();
  } catch (err) {
    await interaction.editReply(
      `Cannot reach local ASR server at \`${ASR_API_URL}\` (${err.message}). Start it first, then try again.`
    );
    return;
  }

  const available = health.whisper_variants || [];
  if (available.length > 0 && !available.includes(model) && mode !== "artst") {
    await interaction.editReply(
      `Requested model \`${model}\` is not loaded on the ASR server (loaded: \`${JSON.stringify(available)}\`).`
    );
    return;
  }

  let connection;
  try {
    connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: interaction.guild.id,
      adapterCreator: interaction.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: true,
    });
    await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
  } catch (err) {
    connection?.destroy();
    await interaction.editReply(`Failed to join **${voiceChannel.name}**: \`${err.message}\``);
    return;
  }

  const session = {
    guild: interaction.guild,
    textChannel: interaction.channel,
    voiceChannelName: voiceChannel.name,
    connection,
    startedAt: new Date(),
    startedMs: Date.now(),
    models: mode,
    whisperVariant: model,
    live,
    stopped: false,
    pendingTurns: [],
    lines: [],
    failedTurns: 0,
    turnCounter: 0,
    speakerCache: new Map(),
    seenUsers: new Set(),
    activeStreams: new Map(),
    liveQueue: Promise.resolve(),
    onSpeakingStart: null,
  };

  sessions.set(interaction.guildId, session);
  attachVoiceReceiver(session);

  const modeNote = live ? "live captions **ON**" : "transcribing on `/stop`";
  await interaction.editReply(
    `Recording **${voiceChannel.name}** (\`mode=${mode}\`, \`whisper=${model}\`, ${modeNote}).\n` +
      "Run `/stop` when the meeting ends to save and upload the full `.md` transcript."
  );
}

async function handleStop(interaction) {
  if (!interaction.guild) {
    await interaction.reply({ content: "Use this command inside a server.", ephemeral: true });
    return;
  }
  const session = sessions.get(interaction.guildId);
  if (!session) {
    await interaction.reply({ content: "Not currently recording in this server.", ephemeral: true });
    return;
  }
  sessions.delete(interaction.guildId);
  await interaction.deferReply();

  session.stopped = true;
  const durationSec = (Date.now() - session.startedMs) / 1000;

  if (session.onSpeakingStart) {
    session.connection.receiver.speaking.off("start", session.onSpeakingStart);
  }
  for (const { opusStream, decoder, flush } of session.activeStreams.values()) {
    flush();
    opusStream.destroy();
    decoder.destroy();
  }
  session.activeStreams.clear();
  session.connection.destroy();

  if (session.live) {
    await interaction.editReply(
      `Stopped **${session.voiceChannelName}** (${formatTimestamp(durationSec)}). Finishing remaining live turns...`
    );
    await session.liveQueue;
  } else {
    const turns = session.pendingTurns.sort((a, b) => a.startSec - b.startSec);
    if (turns.length === 0) {
      await interaction.editReply(
        `Stopped recording **${session.voiceChannelName}** (${formatTimestamp(durationSec)}), but no speech turns were captured.`
      );
      return;
    }

    await interaction.editReply(
      `Stopped **${session.voiceChannelName}** (${formatTimestamp(durationSec)}). Transcribing **${turns.length}** speaker turns with \`${session.models}/${session.whisperVariant}\`...`
    );

    for (let i = 0; i < turns.length; i += 1) {
      await transcribeTurn(session, turns[i]);
      if ((i + 1) % 5 === 0 || i + 1 === turns.length) {
        try {
          await interaction.editReply(
            `Transcribing **${session.voiceChannelName}**: **${i + 1}/${turns.length}** turns done` +
              (session.failedTurns ? ` (${session.failedTurns} failed)` : "") +
              "..."
          );
        } catch {
          // Ignore edit rate limits
        }
      }
    }
  }

  const lines = session.lines.sort((a, b) => a.startSec - b.startSec);
  if (lines.length === 0) {
    await interaction.editReply(
      `Stopped recording **${session.voiceChannelName}** (${formatTimestamp(durationSec)}), but no speech was transcribed.`
    );
    return;
  }

  const markdown = formatMarkdown({
    channelName: session.voiceChannelName,
    startedAt: session.startedAt,
    lines,
    models: session.models,
    whisperVariant: session.whisperVariant,
    durationSec,
  });

  await fs.mkdir(TRANSCRIPTS_DIR, { recursive: true });
  const filename = `${fileTimestamp(session.startedAt)}_${safeSlug(session.voiceChannelName)}.md`;
  const outPath = path.join(TRANSCRIPTS_DIR, filename);
  await fs.writeFile(outPath, markdown, "utf-8");

  const headerLine =
    `**${session.live ? "Full transcript saved" : "Transcript ready"} — #${session.voiceChannelName}** ` +
    `(\`${formatTimestamp(durationSec)}\`, ${lines.length} turns` +
    (session.failedTurns ? `, ${session.failedTurns} failed` : "") +
    `, \`${session.models}/${session.whisperVariant}\`)`;

  const content = session.live
    ? headerLine
    : `${headerLine}\n\n${buildDiscordPreview(lines)}`.slice(0, 2000);

  await interaction.editReply(`Finished transcribing **${session.voiceChannelName}**.`);
  await interaction.channel.send({
    content,
    files: [new AttachmentBuilder(outPath, { name: filename })],
  });
}

async function handleStatus(interaction) {
  const session = interaction.guildId ? sessions.get(interaction.guildId) : null;
  let asrLine;
  try {
    const health = await asrClient.health();
    asrLine = `ASR server: **online** (\`${ASR_API_URL}\`, variants: \`${JSON.stringify(health.whisper_variants || [])}\`, mock: \`${health.mock}\`)`;
  } catch (err) {
    asrLine = `ASR server: **offline** (\`${ASR_API_URL}\` — \`${err.message}\`)`;
  }

  let recLine;
  if (!session) {
    recLine = "Recording: **idle**";
  } else {
    const elapsed = formatTimestamp((Date.now() - session.startedMs) / 1000);
    const turns = session.lines.length + session.pendingTurns.length + session.activeStreams.size;
    recLine = `Recording: **active** in **${session.voiceChannelName}** (\`${elapsed}\`, ~${turns} turns, \`${session.models}/${session.whisperVariant}\`, live: ${session.live ? "ON" : "OFF"})`;
  }

  await interaction.reply({ content: `${recLine}\n${asrLine}`, ephemeral: true });
}

client.once("clientReady", async () => {
  console.log(`[bot] Logged in as ${client.user.tag} (id=${client.user.id})`);
  console.log(`[bot] ASR server configured at ${ASR_API_URL}`);

  // Register slash commands per guild for instant availability (no 1-hour global propagation delay).
  const rest = new REST({ version: "10" }).setToken(TOKEN);
  for (const guild of client.guilds.cache.values()) {
    try {
      await rest.put(Routes.applicationGuildCommands(client.user.id, guild.id), {
        body: commands,
      });
      console.log(`[bot] Registered slash commands in guild "${guild.name}" (${guild.id})`);
    } catch (err) {
      console.error(`[bot] Failed to register commands in guild ${guild.id}:`, err.message || err);
    }
  }
});

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  try {
    if (interaction.commandName === "record") {
      await handleRecord(interaction);
    } else if (interaction.commandName === "stop") {
      await handleStop(interaction);
    } else if (interaction.commandName === "status") {
      await handleStatus(interaction);
    }
  } catch (err) {
    console.error(`[bot] Command /${interaction.commandName} error:`, err);
    const msg = `Error running \`/${interaction.commandName}\`: \`${err.message || err}\``;
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(msg).catch(() => {});
    } else {
      await interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
    }
  }
});

if (!TOKEN || TOKEN === "your_bot_token_here") {
  console.error("Set DISCORD_BOT_TOKEN in .env before starting the bot.");
  process.exit(1);
}

client.login(TOKEN);
