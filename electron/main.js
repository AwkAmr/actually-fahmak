/**
 * Actually Fahmak — Electron main process.
 * Hosts the desktop window, bridges IPC to ActuallyFahmakBot and ASRManager,
 * and cleans up Discord + local ASR child processes on quit.
 */

import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";

import { ASRManager } from "../src/asrManager.js";
import { ActuallyFahmakBot, BOT_DISPLAY_NAME } from "../src/bot.js";
import { ConfigStore, getActiveAsrUrl, listTranscripts } from "../src/configStore.js";
import { PublicTranscriber } from "../src/publicTranscriber.js";
import { renderTranscriptHtml } from "../src/transcript.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_LOGS = 300;

let mainWindow = null;
let configStore = null;
let currentConfig = null;
let bot = null;
let asrManager = null;
let publicTranscriber = null;
const logBuffer = [];

function pushLog(entry) {
  logBuffer.push(entry);
  if (logBuffer.length > MAX_LOGS) {
    logBuffer.splice(0, logBuffer.length - MAX_LOGS);
  }
  sendToRenderer("event:log", entry);
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

async function initServices() {
  const defaultTranscriptsDir = app.isPackaged
    ? path.join(app.getPath("documents"), "Actually Fahmak Transcripts")
    : path.resolve(process.cwd(), "transcripts");

  configStore = new ConfigStore(path.join(app.getPath("userData"), "config.json"), {
    fallbackTranscriptsDir: defaultTranscriptsDir,
  });
  currentConfig = await configStore.load();

  publicTranscriber = new PublicTranscriber(path.join(app.getPath("userData"), "public-model"));
  await publicTranscriber.init();

  bot = new ActuallyFahmakBot({
    token: currentConfig.discordBotToken,
    asrApiUrl: getActiveAsrUrl(currentConfig),
    customTranscriber: currentConfig.asrMode === "builtin" ? publicTranscriber : null,
    defaultWhisperVariant: currentConfig.defaultWhisperVariant,
    defaultModels: currentConfig.defaultModels,
    silenceGapSeconds: currentConfig.silenceGapSeconds,
    transcriptsDir: currentConfig.transcriptsDir,
    saveDebugAudio: currentConfig.saveDebugAudio,
  });

  asrManager = new ASRManager();

  bot.on("log", pushLog);
  bot.on("status", (status) => sendToRenderer("event:botStatus", status));
  bot.on("transcript", (info) => sendToRenderer("event:transcript", info));

  asrManager.on("log", pushLog);
  asrManager.on("health", (health) => {
    if (currentConfig.asrMode !== "builtin") {
      sendToRenderer("event:asrHealth", health);
    }
  });
  asrManager.on("process", (proc) => sendToRenderer("event:asrProcess", proc));

  publicTranscriber.on("log", pushLog);
  publicTranscriber.on("status", (status) => {
    sendToRenderer("event:publicModel", status);
    if (currentConfig.asrMode === "builtin") {
      checkActiveHealth().catch(() => {});
    }
  });

  asrManager.startHealthMonitor(() => {
    if (currentConfig.asrMode === "builtin") {
      checkActiveHealth().catch(() => {});
      return "";
    }
    return getActiveAsrUrl(currentConfig);
  }, 15_000);
}

async function checkActiveHealth(overrideUrl) {
  if (!overrideUrl && currentConfig.asrMode === "builtin") {
    const start = Date.now();
    try {
      const data = await publicTranscriber.health();
      const health = {
        ok: true,
        url: "builtin://whisper-large-v3-turbo",
        latencyMs: Date.now() - start,
        whisperVariants: data.whisper_variants,
        mock: false,
        builtin: true,
        error: null,
        checkedAt: new Date().toISOString(),
      };
      sendToRenderer("event:asrHealth", health);
      return health;
    } catch (err) {
      const health = {
        ok: false,
        url: "builtin://whisper-large-v3-turbo",
        latencyMs: Date.now() - start,
        whisperVariants: [],
        mock: null,
        builtin: true,
        error: err.message || String(err),
        checkedAt: new Date().toISOString(),
      };
      sendToRenderer("event:asrHealth", health);
      return health;
    }
  }
  return asrManager.checkHealth(overrideUrl || getActiveAsrUrl(currentConfig));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 900,
    minHeight: 620,
    title: BOT_DISPLAY_NAME,
    icon: path.join(__dirname, "..", "build", "icon.png"),
    backgroundColor: "#0a151c",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));

  mainWindow.on("close", (event) => {
    if (!isQuitting && currentConfig?.minimizeOnClose) {
      event.preventDefault();
      mainWindow.minimize();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function registerIpc() {
  ipcMain.handle("config:get", async () => {
    return {
      config: currentConfig,
      activeAsrUrl: getActiveAsrUrl(currentConfig),
    };
  });

  ipcMain.handle("config:save", async (_event, partial) => {
    currentConfig = await configStore.save(partial);
    const activeAsrUrl = getActiveAsrUrl(currentConfig);
    bot.updateConfig({
      token: currentConfig.discordBotToken,
      asrApiUrl: activeAsrUrl,
      customTranscriber: currentConfig.asrMode === "builtin" ? publicTranscriber : null,
      defaultWhisperVariant: currentConfig.defaultWhisperVariant,
      defaultModels: currentConfig.defaultModels,
      silenceGapSeconds: currentConfig.silenceGapSeconds,
      transcriptsDir: currentConfig.transcriptsDir,
      saveDebugAudio: currentConfig.saveDebugAudio,
    });
    checkActiveHealth().catch(() => {});
    return { config: currentConfig, activeAsrUrl };
  });

  ipcMain.handle("dialog:pickFolder", async (_event, title = "Select Folder") => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title,
      properties: ["openDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle("bot:status", async () => bot.getStatus());

  ipcMain.handle("bot:start", async () => {
    bot.updateConfig({
      token: currentConfig.discordBotToken,
      asrApiUrl: getActiveAsrUrl(currentConfig),
      customTranscriber: currentConfig.asrMode === "builtin" ? publicTranscriber : null,
      defaultWhisperVariant: currentConfig.defaultWhisperVariant,
      defaultModels: currentConfig.defaultModels,
      silenceGapSeconds: currentConfig.silenceGapSeconds,
      transcriptsDir: currentConfig.transcriptsDir,
      saveDebugAudio: currentConfig.saveDebugAudio,
    });
    return bot.start();
  });

  ipcMain.handle("bot:stop", async () => bot.stop());

  ipcMain.handle("asr:state", async () => ({
    process: asrManager.getProcessState(),
    health: await checkActiveHealth(),
    activeUrl: getActiveAsrUrl(currentConfig),
    publicModel: publicTranscriber.getStatus(),
  }));

  ipcMain.handle("asr:healthCheck", async (_event, customUrl) => {
    return checkActiveHealth(customUrl || undefined);
  });

  ipcMain.handle("publicModel:status", async () => publicTranscriber.getStatus());
  ipcMain.handle("publicModel:install", async () => {
    await publicTranscriber.install();
    return publicTranscriber.getStatus();
  });
  ipcMain.handle("publicModel:uninstall", async () => publicTranscriber.uninstall());

  ipcMain.handle("asr:startLocal", async () => {
    return asrManager.startLocal({
      dir: currentConfig.localServerDir,
      command: currentConfig.localServerCommand,
      port: currentConfig.localPort,
    });
  });

  ipcMain.handle("asr:stopLocal", async () => asrManager.stopLocal());

  ipcMain.handle("transcripts:list", async () => {
    return listTranscripts(currentConfig.transcriptsDir);
  });

  ipcMain.handle("transcripts:read", async (_event, filePath) => {
    const resolvedDir = path.resolve(currentConfig.transcriptsDir);
    const resolvedFile = path.resolve(filePath);
    if (!resolvedFile.startsWith(resolvedDir + path.sep)) {
      throw new Error("Transcript path is outside the configured transcripts folder.");
    }
    const raw = await fs.readFile(resolvedFile, "utf-8");
    return { raw, html: renderTranscriptHtml(raw) };
  });

  ipcMain.handle("transcripts:openFolder", async () => {
    await fs.mkdir(currentConfig.transcriptsDir, { recursive: true });
    await shell.openPath(currentConfig.transcriptsDir);
    return true;
  });

  ipcMain.handle("transcripts:openFile", async (_event, filePath) => {
    const errMsg = await shell.openPath(filePath);
    if (errMsg) {
      shell.showItemInFolder(filePath);
      return { ok: false, error: errMsg, fallback: "folder" };
    }
    return { ok: true, error: null, fallback: null };
  });

  ipcMain.handle("app:quit", async () => {
    app.quit();
    return true;
  });

  ipcMain.handle("logs:get", async () => logBuffer.slice());

  ipcMain.handle("shell:openExternal", async (_event, url) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
    }
  });
}

let isQuitting = false;

app.whenReady().then(async () => {
  await initServices();
  registerIpc();
  createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

app.on("before-quit", (event) => {
  if (isQuitting) return;
  event.preventDefault();
  isQuitting = true;
  Promise.allSettled([
    asrManager?.stopHealthMonitor(),
    bot?.stop(),
    asrManager?.stopLocal(),
  ]).finally(() => {
    app.exit(0);
  });
});
