/**
 * Actually Fahmak — Discord bot controller.
 * Manages Discord login, native Integrations command permissions, per-speaker DAVE E2EE voice receive,
 * and ASR transcription. Designed to run either from the CLI or inside the Electron desktop app.
 */

import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";

import {
  ActivityType,
  AttachmentBuilder,
  Client,
  GatewayIntentBits,
  InteractionContextType,
  PermissionFlagsBits,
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

export const BOT_DISPLAY_NAME = "Actually Fahmak";

/**
 * Build slash command definitions locked to Administrators by default.
 * Server owners grant/deny specific roles, users, or channels in:
 * Discord -> Server Settings -> Integrations -> Actually Fahmak.
 */
export function buildSlashCommands() {
  const adminDefault = PermissionFlagsBits.Administrator;
  return [
    new SlashCommandBuilder()
      .setName("record")
      .setDescription("Join your voice channel and record per-speaker turns for transcription.")
      .setContexts(InteractionContextType.Guild)
      .setDefaultMemberPermissions(adminDefault)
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
      .setDescription("Stop recording, transcribe all speaker turns, and post the transcript.")
      .setContexts(InteractionContextType.Guild)
      .setDefaultMemberPermissions(adminDefault),
    new SlashCommandBuilder()
      .setName("status")
      .setDescription("Check recording status and ASR server health.")
      .setContexts(InteractionContextType.Guild)
      .setDefaultMemberPermissions(adminDefault),
  ].map((c) => c.toJSON());
}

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

export class ActuallyFahmakBot extends EventEmitter {
  constructor(options = {}) {
    super();
    this.token = (options.token || "").trim();
    this.asrApiUrl = (options.asrApiUrl || "http://127.0.0.1:8907").replace(/\/+$/, "");
    this.defaultWhisperVariant = options.defaultWhisperVariant || "large";
    this.defaultModels = options.defaultModels || "fused";
    this.silenceGapMs = Math.round(Number(options.silenceGapSeconds ?? 1.2) * 1000);
    this.maxTurnSec = Number(options.maxTurnSeconds ?? 25.0);
    this.minTurnSec = Number(options.minTurnSeconds ?? 0.5);
    this.transcriptsDir = path.resolve(options.transcriptsDir || "transcripts");
    this.saveDebugAudio = Boolean(options.saveDebugAudio);

    this.customTranscriber = options.customTranscriber || null;
    this.asrClient = new ASRClient(this.asrApiUrl);
    this.client = null;
    this.sessions = new Map();
    this.state = "stopped";
    this.botTag = null;
    this.botId = null;
    this.lastError = null;
  }

  get maxTurnBytes() {
    return Math.floor(this.maxTurnSec * DISCORD_BYTES_PER_SEC);
  }

  get minTurnBytes() {
    return Math.floor(this.minTurnSec * DISCORD_BYTES_PER_SEC);
  }

  get activeTranscriber() {
    return this.customTranscriber || this.asrClient;
  }

  updateConfig(partial = {}) {
    if (partial.token !== undefined) this.token = String(partial.token).trim();
    if (partial.customTranscriber !== undefined) {
      this.customTranscriber = partial.customTranscriber || null;
    }
    if (partial.asrApiUrl !== undefined) {
      this.asrApiUrl = String(partial.asrApiUrl).replace(/\/+$/, "");
      this.asrClient = new ASRClient(this.asrApiUrl);
    }
    if (partial.defaultWhisperVariant !== undefined) {
      this.defaultWhisperVariant = partial.defaultWhisperVariant;
    }
    if (partial.defaultModels !== undefined) this.defaultModels = partial.defaultModels;
    if (partial.silenceGapSeconds !== undefined) {
      this.silenceGapMs = Math.round(Number(partial.silenceGapSeconds) * 1000);
    }
    if (partial.maxTurnSeconds !== undefined) this.maxTurnSec = Number(partial.maxTurnSeconds);
    if (partial.minTurnSeconds !== undefined) this.minTurnSec = Number(partial.minTurnSeconds);
    if (partial.transcriptsDir !== undefined) {
      this.transcriptsDir = path.resolve(partial.transcriptsDir);
    }
    if (partial.saveDebugAudio !== undefined) {
      this.saveDebugAudio = Boolean(partial.saveDebugAudio);
    }
  }

  getStatus() {
    const activeSessions = [];
    for (const [guildId, session] of this.sessions.entries()) {
      activeSessions.push({
        guildId,
        guildName: session.guild.name,
        channelName: session.voiceChannelName,
        elapsedSec: (Date.now() - session.startedMs) / 1000,
        models: session.models,
        whisperVariant: session.whisperVariant,
        live: session.live,
        turns: session.lines.length + session.pendingTurns.length + session.activeStreams.size,
      });
    }

    return {
      name: BOT_DISPLAY_NAME,
      state: this.state,
      tag: this.botTag,
      userId: this.botId,
      guildCount: this.client?.guilds?.cache?.size ?? 0,
      asrApiUrl: this.asrApiUrl,
      activeSessions,
      lastError: this.lastError,
    };
  }

  _log(level, source, message) {
    const entry = { ts: new Date().toISOString(), level, source, message };
    this.emit("log", entry);
  }

  _setState(nextState, errorMessage = null) {
    this.state = nextState;
    this.lastError = errorMessage;
    this.emit("status", this.getStatus());
  }

  async start() {
    if (this.state === "running" || this.state === "starting") {
      return this.getStatus();
    }
    if (!this.token || this.token === "your_bot_token_here") {
      const msg = "Discord bot token is missing. Enter a valid token before starting.";
      this._setState("error", msg);
      throw new Error(msg);
    }

    this._setState("starting", null);
    this._log("info", "bot", `Starting ${BOT_DISPLAY_NAME}...`);

    const client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    });
    this.client = client;

    const commands = buildSlashCommands();

    const readyPromise = new Promise((resolve, reject) => {
      const onError = (err) => {
        reject(err);
      };
      client.once("error", onError);
      client.once("clientReady", async () => {
        client.off("error", onError);
        this.botTag = client.user.tag;
        this.botId = client.user.id;

        try {
          client.user.setPresence({
            activities: [{ name: "Egyptian–English calls", type: ActivityType.Listening }],
            status: "online",
          });
        } catch {
          // Presence update is optional
        }

        this._log("info", "bot", `Connected as ${client.user.tag} (id=${client.user.id})`);
        this._log("info", "bot", `ASR endpoint set to ${this.asrApiUrl}`);

        await this._registerCommands(commands);
        this._setState("running", null);
        resolve();
      });
    });

    client.on("guildCreate", async (guild) => {
      await this._registerGuildCommands(guild, commands);
      this.emit("status", this.getStatus());
    });

    client.on("interactionCreate", async (interaction) => {
      if (!interaction.isChatInputCommand()) return;
      try {
        if (interaction.commandName === "record") {
          await this._handleRecord(interaction);
        } else if (interaction.commandName === "stop") {
          await this._handleStop(interaction);
        } else if (interaction.commandName === "status") {
          await this._handleStatus(interaction);
        }
      } catch (err) {
        this._log("error", "bot", `Command /${interaction.commandName} error: ${err.message || err}`);
        const msg = `Error running \`/${interaction.commandName}\`: \`${err.message || err}\``;
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply(msg).catch(() => {});
        } else {
          await interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
        }
      }
    });

    try {
      await client.login(this.token);
      await readyPromise;
      return this.getStatus();
    } catch (err) {
      const msg = err.message || String(err);
      this._log("error", "bot", `Failed to connect to Discord: ${msg}`);
      try {
        client.destroy();
      } catch {
        // Ignore cleanup errors
      }
      this.client = null;
      this._setState("error", msg);
      throw err;
    }
  }

  async stop() {
    if (this.state === "stopped") return this.getStatus();
    this._log("info", "bot", `Stopping ${BOT_DISPLAY_NAME}...`);

    for (const session of this.sessions.values()) {
      session.stopped = true;
      if (session.onSpeakingStart) {
        session.connection.receiver.speaking.off("start", session.onSpeakingStart);
      }
      for (const { opusStream, decoder } of session.activeStreams.values()) {
        opusStream.destroy();
        decoder.destroy();
      }
      session.activeStreams.clear();
      session.connection.destroy();
    }
    this.sessions.clear();

    if (this.client) {
      try {
        await this.client.destroy();
      } catch {
        // Ignore destroy errors
      }
      this.client = null;
    }
    this.botTag = null;
    this.botId = null;
    this._setState("stopped", null);
    this._log("info", "bot", `${BOT_DISPLAY_NAME} disconnected.`);
    return this.getStatus();
  }

  async _registerCommands(commands) {
    if (!this.client) return;
    for (const guild of this.client.guilds.cache.values()) {
      await this._registerGuildCommands(guild, commands);
    }
  }

  async _registerGuildCommands(guild, commands) {
    if (!this.client?.user) return;
    const rest = new REST({ version: "10" }).setToken(this.token);
    try {
      await rest.put(Routes.applicationGuildCommands(this.client.user.id, guild.id), {
        body: commands,
      });
      this._log(
        "info",
        "bot",
        `Registered slash commands in "${guild.name}" (default: Administrators; customize in Server Settings -> Integrations)`
      );
    } catch (err) {
      this._log(
        "error",
        "bot",
        `Failed to register commands in guild ${guild.id}: ${err.message || err}`
      );
    }
  }

  async _resolveSpeaker(guild, userId, cache) {
    if (cache.has(userId)) return cache.get(userId);
    let name = `User-${userId}`;
    try {
      const member = guild.members.cache.get(userId) || (await guild.members.fetch(userId));
      if (member) name = member.displayName;
    } catch {
      try {
        const user = await this.client.users.fetch(userId);
        if (user) name = user.displayName || user.username;
      } catch {
        // Keep fallback name
      }
    }
    cache.set(userId, name);
    return name;
  }

  async _transcribeTurn(session, turn) {
    const speaker = await this._resolveSpeaker(session.guild, turn.userId, session.speakerCache);
    session.turnCounter += 1;
    const idx = session.turnCounter;
    const wavBuffer = pcmToWav(turn.pcm);

    if (this.saveDebugAudio) {
      await fs.mkdir(this.transcriptsDir, { recursive: true });
      const debugPath = path.join(
        this.transcriptsDir,
        `debug_turn_${String(idx).padStart(4, "0")}.wav`
      );
      await fs.writeFile(debugPath, wavBuffer);
      this._log(
        "info",
        "audio",
        `Saved ${path.basename(debugPath)} (${pcmDurationSec(turn.pcm.length).toFixed(2)}s, ${wavBuffer.length} bytes, speaker=${speaker})`
      );
    }

    try {
      const res = await this.activeTranscriber.transcribeWav(wavBuffer, {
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
      this._log("error", "asr", `Turn ${idx} (${speaker}) failed: ${err.message || err}`);
    }
    return null;
  }

  _enqueueTurn(session, turn) {
    if (turn.pcm.length < this.minTurnBytes) {
      return;
    }
    if (session.live) {
      // Serialize live transcriptions so local GPU VRAM stays bounded.
      session.liveQueue = session.liveQueue.then(async () => {
        const line = await this._transcribeTurn(session, turn);
        if (line) {
          const msg = `\`[${formatTimestamp(line.startSec)}]\` **${line.speaker}:** ${line.text}`;
          try {
            await session.textChannel.send(msg.slice(0, 2000));
          } catch (err) {
            this._log("warn", "discord", `Failed to post live line: ${err.message || err}`);
          }
        }
      });
    } else {
      session.pendingTurns.push(turn);
    }
  }

  _attachVoiceReceiver(session) {
    const { receiver } = session.connection;

    const onSpeakingStart = (userId) => {
      if (session.stopped || session.activeStreams.has(userId)) return;

      const opusStream = receiver.subscribe(userId, {
        end: {
          behavior: EndBehaviorType.AfterSilence,
          duration: this.silenceGapMs,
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
        if (totalBytes >= this.minTurnBytes) {
          const pcm = Buffer.concat(chunks);
          const dur = pcmDurationSec(pcm.length);
          this._enqueueTurn(session, {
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
        this._log("info", "voice", `Receiving DAVE-decrypted audio from user_id=${userId}`);
      }

      decoder.on("data", (chunk) => {
        if (totalBytes === 0) {
          turnStartSec = (Date.now() - session.startedMs) / 1000;
        }
        chunks.push(chunk);
        totalBytes += chunk.length;
        if (totalBytes >= this.maxTurnBytes) {
          flush();
        }
      });

      const cleanup = () => {
        flush();
        session.activeStreams.delete(userId);
      };

      opusStream.on("error", (err) => {
        this._log("warn", "voice", `Opus stream error for ${userId}: ${err.message || err}`);
        cleanup();
      });
      decoder.on("error", (err) => {
        this._log("warn", "voice", `Opus decoder error for ${userId}: ${err.message || err}`);
        cleanup();
      });
      decoder.on("end", cleanup);
      decoder.on("close", cleanup);

      opusStream.pipe(decoder);
    };

    session.onSpeakingStart = onSpeakingStart;
    receiver.speaking.on("start", onSpeakingStart);
  }

  async _handleRecord(interaction) {
    if (!interaction.guild) {
      await interaction.reply({ content: "Use this command inside a server.", ephemeral: true });
      return;
    }
    if (this.sessions.has(interaction.guildId)) {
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

    const model = interaction.options.getString("model") || this.defaultWhisperVariant;
    const mode = interaction.options.getString("mode") || this.defaultModels;
    const live = interaction.options.getBoolean("live") ?? false;

    await interaction.deferReply();

    let health;
    try {
      health = await this.activeTranscriber.health();
    } catch (err) {
      await interaction.editReply(
        `Cannot reach transcriber (${err.message}). Check the Transcriber tab in ${BOT_DISPLAY_NAME}.`
      );
      return;
    }

    const available = health.whisper_variants || [];
    if (!health.builtin && available.length > 0 && !available.includes(model) && mode !== "artst") {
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

    this.sessions.set(interaction.guildId, session);
    this._attachVoiceReceiver(session);
    this.emit("status", this.getStatus());
    this._log(
      "info",
      "voice",
      `Started recording #${voiceChannel.name} (mode=${mode}, whisper=${model}, live=${live})`
    );

    const modeNote = live ? "live captions **ON**" : "transcribing on `/stop`";
    await interaction.editReply(
      `**${BOT_DISPLAY_NAME}** is recording **${voiceChannel.name}** (\`mode=${mode}\`, \`whisper=${model}\`, ${modeNote}).\n` +
        "Run `/stop` when the meeting ends to save and upload the full `.md` transcript."
    );
  }

  async _handleStop(interaction) {
    if (!interaction.guild) {
      await interaction.reply({ content: "Use this command inside a server.", ephemeral: true });
      return;
    }
    const session = this.sessions.get(interaction.guildId);
    if (!session) {
      await interaction.reply({ content: "Not currently recording in this server.", ephemeral: true });
      return;
    }
    this.sessions.delete(interaction.guildId);
    this.emit("status", this.getStatus());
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
        await this._transcribeTurn(session, turns[i]);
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

    await fs.mkdir(this.transcriptsDir, { recursive: true });
    const filename = `${fileTimestamp(session.startedAt)}_${safeSlug(session.voiceChannelName)}.md`;
    const outPath = path.join(this.transcriptsDir, filename);
    await fs.writeFile(outPath, markdown, "utf-8");

    this._log(
      "info",
      "transcript",
      `Saved ${filename} (${lines.length} turns, ${formatTimestamp(durationSec)})`
    );
    this.emit("transcript", {
      filename,
      path: outPath,
      channelName: session.voiceChannelName,
      turns: lines.length,
      durationSec,
    });

    const headerLine =
      `**${BOT_DISPLAY_NAME} — ${session.live ? "Full transcript saved" : "Transcript ready"} (#${session.voiceChannelName})** ` +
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

  async _handleStatus(interaction) {
    const session = interaction.guildId ? this.sessions.get(interaction.guildId) : null;
    let asrLine;
    try {
      const health = await this.activeTranscriber.health();
      const target = health.builtin ? "built-in public model" : this.asrApiUrl;
      asrLine = `ASR server: **online** (\`${target}\`, variants: \`${JSON.stringify(health.whisper_variants || [])}\`, mock: \`${health.mock}\`)`;
    } catch (err) {
      asrLine = `ASR server: **offline** (\`${this.asrApiUrl}\` — \`${err.message}\`)`;
    }

    let recLine;
    if (!session) {
      recLine = "Recording: **idle**";
    } else {
      const elapsed = formatTimestamp((Date.now() - session.startedMs) / 1000);
      const turns = session.lines.length + session.pendingTurns.length + session.activeStreams.size;
      recLine = `Recording: **active** in **${session.voiceChannelName}** (\`${elapsed}\`, ~${turns} turns, \`${session.models}/${session.whisperVariant}\`, live: ${session.live ? "ON" : "OFF"})`;
    }

    await interaction.reply({
      content: `**${BOT_DISPLAY_NAME}**\n${recLine}\n${asrLine}`,
      ephemeral: true,
    });
  }
}
