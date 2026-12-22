/**
 * Preload bridge exposing a narrow, safe IPC surface to the renderer UI.
 */

const { contextBridge, ipcRenderer } = require("electron");

function subscribe(channel, handler) {
  const wrapped = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

contextBridge.exposeInMainWorld("fahmak", {
  getConfig: () => ipcRenderer.invoke("config:get"),
  saveConfig: (partial) => ipcRenderer.invoke("config:save", partial),
  pickFolder: (title) => ipcRenderer.invoke("dialog:pickFolder", title),

  getBotStatus: () => ipcRenderer.invoke("bot:status"),
  startBot: () => ipcRenderer.invoke("bot:start"),
  stopBot: () => ipcRenderer.invoke("bot:stop"),

  getAsrState: () => ipcRenderer.invoke("asr:state"),
  checkAsrHealth: (url) => ipcRenderer.invoke("asr:healthCheck", url),
  startLocalAsr: () => ipcRenderer.invoke("asr:startLocal"),
  stopLocalAsr: () => ipcRenderer.invoke("asr:stopLocal"),

  getPublicModelStatus: () => ipcRenderer.invoke("publicModel:status"),
  installPublicModel: () => ipcRenderer.invoke("publicModel:install"),
  uninstallPublicModel: () => ipcRenderer.invoke("publicModel:uninstall"),

  listTranscripts: () => ipcRenderer.invoke("transcripts:list"),
  readTranscript: (filePath) => ipcRenderer.invoke("transcripts:read", filePath),
  openTranscriptsFolder: () => ipcRenderer.invoke("transcripts:openFolder"),
  openFile: (filePath) => ipcRenderer.invoke("transcripts:openFile", filePath),

  getLogs: () => ipcRenderer.invoke("logs:get"),
  openExternal: (url) => ipcRenderer.invoke("shell:openExternal", url),
  quitApp: () => ipcRenderer.invoke("app:quit"),

  onBotStatus: (cb) => subscribe("event:botStatus", cb),
  onAsrHealth: (cb) => subscribe("event:asrHealth", cb),
  onAsrProcess: (cb) => subscribe("event:asrProcess", cb),
  onPublicModel: (cb) => subscribe("event:publicModel", cb),
  onLog: (cb) => subscribe("event:log", cb),
  onTranscript: (cb) => subscribe("event:transcript", cb),
});
