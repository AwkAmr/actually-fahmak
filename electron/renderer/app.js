/* Actually Fahmak — Renderer UI controller */

const state = {
  config: null,
  activeAsrUrl: "",
  botStatus: null,
  asrHealth: null,
  asrProcess: null,
  selectedTranscriptPath: null,
  selectedTranscriptText: "",
};

const $ = (id) => document.getElementById(id);

let toastTimer = null;
function showToast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("visible"), 3200);
}

function setActiveView(viewName) {
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === viewName);
  });
  document.querySelectorAll(".view").forEach((sec) => {
    sec.classList.toggle("active", sec.id === `view-${viewName}`);
  });
  if (viewName === "transcripts") {
    refreshTranscripts();
  }
}

function setAsrModeUI(mode) {
  document.querySelectorAll(".mode-option").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.asrMode === mode);
  });
  $("panel-builtin").classList.toggle("hidden", mode !== "builtin");
  $("panel-remote").classList.toggle("hidden", mode !== "remote");
  $("panel-local").classList.toggle("hidden", mode !== "local");
  const modeLabel =
    mode === "builtin" ? "Built-in public" : mode === "local" ? "Local folder" : "Remote URL";
  $("rail-asr-mode").textContent = modeLabel;
}

function populateConfigForm(cfg) {
  setAsrModeUI(cfg.asrMode);
  $("input-remote-url").value = cfg.remoteAsrUrl || "";
  $("input-local-dir").value = cfg.localServerDir || "";
  $("input-local-port").value = cfg.localPort || 8907;
  $("input-local-cmd").value = cfg.localServerCommand || "";

  $("input-bot-token").value = cfg.discordBotToken || "";
  $("select-whisper-variant").value = cfg.defaultWhisperVariant || "large";
  $("select-models").value = cfg.defaultModels || "fused";
  $("input-silence-gap").value = cfg.silenceGapSeconds ?? 1.2;
  $("input-transcripts-dir").value = cfg.transcriptsDir || "";
  $("input-save-debug").checked = Boolean(cfg.saveDebugAudio);
  $("input-minimize-on-close").checked = Boolean(cfg.minimizeOnClose);
}

function renderBotStatus(status) {
  state.botStatus = status;
  const isRunning = status.state === "running";
  const isStarting = status.state === "starting";
  const isError = status.state === "error";
  const recordingCount = status.activeSessions?.length || 0;

  // Signal bars animation
  const bars = $("signal-bars");
  bars.classList.toggle("online", isRunning && recordingCount === 0);
  bars.classList.toggle("recording", recordingCount > 0);

  // Master connect button
  const topBtn = $("top-bot-toggle");
  const studioBtn = $("studio-bot-btn");
  if (isStarting) {
    topBtn.textContent = "Connecting...";
    studioBtn.textContent = "Connecting...";
    topBtn.disabled = true;
    studioBtn.disabled = true;
  } else if (isRunning) {
    topBtn.textContent = "Disconnect bot";
    studioBtn.textContent = "Disconnect bot";
    topBtn.disabled = false;
    studioBtn.disabled = false;
  } else {
    topBtn.textContent = "Connect bot";
    studioBtn.textContent = "Connect bot";
    topBtn.disabled = false;
    studioBtn.disabled = false;
  }

  // Pills & rail
  const pill = $("studio-bot-pill");
  pill.className = "pill";
  if (isRunning) {
    pill.textContent = recordingCount > 0 ? "Recording" : "Online";
    pill.classList.add("online");
    $("rail-bot-state").textContent = recordingCount > 0 ? "Recording" : "Online";
    $("studio-bot-detail").textContent = `Connected as ${status.tag || "Actually Fahmak"} in ${status.guildCount} server${status.guildCount === 1 ? "" : "s"}.`;
  } else if (isStarting) {
    pill.textContent = "Connecting";
    pill.classList.add("warn");
    $("rail-bot-state").textContent = "Connecting";
    $("studio-bot-detail").textContent = "Logging in to Discord and registering slash commands...";
  } else if (isError) {
    pill.textContent = "Error";
    pill.classList.add("error");
    $("rail-bot-state").textContent = "Error";
    $("studio-bot-detail").textContent = status.lastError || "Failed to connect to Discord.";
  } else {
    pill.textContent = "Offline";
    $("rail-bot-state").textContent = "Offline";
    $("studio-bot-detail").textContent =
      "Not connected yet. Add your bot token in Discord bot settings.";
  }

  // Active sessions
  const listEl = $("active-sessions-list");
  $("active-sessions-count").textContent = `${recordingCount} active`;
  if (recordingCount === 0) {
    listEl.innerHTML =
      '<p class="empty-note">No calls are being recorded right now. Join a voice channel in Discord and run <code>/record</code>.</p>';
  } else {
    listEl.innerHTML = "";
    for (const s of status.activeSessions) {
      const row = document.createElement("div");
      row.className = "session-row";
      const mins = Math.floor(s.elapsedSec / 60);
      const secs = Math.floor(s.elapsedSec % 60);
      const dur = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
      row.innerHTML = `
        <div><strong>#${escapeHtml(s.channelName)}</strong> <span style="color:var(--ink-muted)">(${escapeHtml(s.guildName)})</span></div>
        <div class="mono-line">${dur}, ${s.turns} turns (${escapeHtml(s.models)}/${escapeHtml(s.whisperVariant)})</div>
      `;
      listEl.appendChild(row);
    }
  }
}

function renderAsrHealth(health) {
  state.asrHealth = health;
  const topLed = $("top-health-led");
  const topText = $("top-health-text");
  const studioPill = $("studio-asr-pill");
  const studioUrl = $("studio-asr-url");
  const studioDetail = $("studio-asr-detail");
  const asrLed = $("asr-health-led");
  const asrTitle = $("asr-health-title");
  const asrSub = $("asr-health-sub");

  studioUrl.textContent = health.url || state.activeAsrUrl || "No URL configured";
  topLed.className = "led";
  asrLed.className = "led";
  studioPill.className = "pill";

  if (health.ok) {
    const variants = health.whisperVariants?.length
      ? health.whisperVariants.join(", ")
      : "default";
    topLed.classList.add("online");
    asrLed.classList.add("online");
    studioPill.classList.add("online");

    topText.textContent = `Transcriber online (${health.latencyMs} ms)`;
    studioPill.textContent = "Online";
    studioDetail.textContent = `Healthy (${health.latencyMs} ms). Loaded models: ${variants}.`;
    asrTitle.textContent = `Connected (${health.latencyMs} ms)`;
    asrSub.textContent = `Endpoint ${health.url} is healthy. Loaded models: ${variants}.`;
  } else {
    topLed.classList.add("offline");
    asrLed.classList.add("offline");
    studioPill.classList.add("error");

    topText.textContent = "Transcriber offline";
    studioPill.textContent = "Offline";
    studioDetail.textContent = health.error || "Cannot reach /health endpoint.";
    asrTitle.textContent = "Transcriber unreachable";
    asrSub.textContent = health.error || "Start the local server or check your URL.";
  }
}

function renderPublicModel(pm) {
  const pill = $("public-model-pill");
  const meta = $("public-model-meta");
  const installBtn = $("btn-install-public");
  const removeBtn = $("btn-remove-public");
  const track = $("public-progress-track");
  const fill = $("public-progress-fill");

  pill.className = "pill";
  if (pm.state === "downloading" || pm.state === "loading") {
    pill.textContent = pm.state === "downloading" ? `Downloading ${pm.progress}%` : "Loading";
    pill.classList.add("warn");
    meta.textContent = pm.progressFile ? `Fetching ${pm.progressFile}...` : "Preparing public Whisper model...";
    installBtn.disabled = true;
    removeBtn.disabled = true;
    track.classList.remove("hidden");
    fill.style.width = `${Math.max(5, pm.progress || 0)}%`;
  } else if (pm.installed) {
    pill.textContent = "Installed";
    pill.classList.add("online");
    meta.textContent = `${pm.label} ready locally.`;
    installBtn.textContent = "Installed";
    installBtn.disabled = true;
    removeBtn.disabled = false;
    track.classList.add("hidden");
  } else if (pm.state === "error") {
    pill.textContent = "Error";
    pill.classList.add("error");
    meta.textContent = pm.lastError || "Download failed.";
    installBtn.textContent = "Retry download";
    installBtn.disabled = false;
    removeBtn.disabled = true;
    track.classList.add("hidden");
  } else {
    pill.textContent = "Not installed";
    meta.textContent = "Standard whisper-large-v3-turbo (~800 MB download).";
    installBtn.textContent = "Download public model";
    installBtn.disabled = false;
    removeBtn.disabled = true;
    track.classList.add("hidden");
  }
}

function renderAsrProcess(proc) {
  state.asrProcess = proc;
  const pill = $("local-proc-pill");
  const meta = $("local-proc-meta");
  const startBtn = $("btn-start-local");
  const stopBtn = $("btn-stop-local");

  pill.className = "pill";
  if (proc.state === "running") {
    pill.textContent = "Running";
    pill.classList.add("online");
    meta.textContent = `PID ${proc.pid} serving ${proc.url}`;
    startBtn.disabled = true;
    stopBtn.disabled = false;
  } else if (proc.state === "starting") {
    pill.textContent = "Starting";
    pill.classList.add("warn");
    meta.textContent = `Booting local server (PID ${proc.pid || "..."})...`;
    startBtn.disabled = true;
    stopBtn.disabled = false;
  } else if (proc.state === "error") {
    pill.textContent = "Error";
    pill.classList.add("error");
    meta.textContent = proc.lastError || "Local process exited with an error.";
    startBtn.disabled = false;
    stopBtn.disabled = true;
  } else {
    pill.textContent = "Stopped";
    meta.textContent = "Local process is not running.";
    startBtn.disabled = false;
    stopBtn.disabled = true;
  }
}

function appendLog(entry) {
  const well = $("log-well");
  const row = document.createElement("div");
  row.className = `log-line ${entry.level || "info"}`;
  const time = entry.ts ? new Date(entry.ts).toLocaleTimeString() : "";
  row.innerHTML = `
    <span class="log-ts">${escapeHtml(time)}</span>
    <span class="log-src">[${escapeHtml(entry.source || "app")}]</span>
    <span class="log-msg">${escapeHtml(entry.message || "")}</span>
  `;
  well.appendChild(row);
  if (well.children.length > 350) {
    well.removeChild(well.firstChild);
  }
  well.scrollTop = well.scrollHeight;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function refreshTranscripts() {
  const items = await window.fahmak.listTranscripts();
  const list = $("transcript-list");
  if (!items.length) {
    list.innerHTML = '<p class="empty-note">No saved transcripts yet.</p>';
    return;
  }

  list.innerHTML = "";
  for (const item of items) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "transcript-item";
    if (item.path === state.selectedTranscriptPath) btn.classList.add("active");
    const dateStr = new Date(item.updatedAt).toLocaleString();
    const kb = (item.sizeBytes / 1024).toFixed(1);
    btn.innerHTML = `<strong>${escapeHtml(item.filename)}</strong><small>${escapeHtml(dateStr)}, ${kb} KB</small>`;
    btn.addEventListener("click", () => selectTranscript(item));
    list.appendChild(btn);
  }
}

async function selectTranscript(item) {
  state.selectedTranscriptPath = item.path;
  try {
    const result = await window.fahmak.readTranscript(item.path);
    const raw = typeof result === "string" ? result : result.raw;
    const html = typeof result === "string" ? null : result.html;
    state.selectedTranscriptText = raw;
    $("preview-filename").textContent = item.filename;
    $("btn-copy-transcript").disabled = false;
    $("btn-open-transcript-file").disabled = false;

    const body = $("preview-body");
    if (html) {
      body.innerHTML = html;
    } else {
      body.textContent = raw;
    }
    refreshTranscripts();
  } catch (err) {
    showToast(`Could not read transcript: ${err.message}`);
  }
}

async function toggleBot() {
  if (state.botStatus?.state === "running") {
    await window.fahmak.stopBot();
    showToast("Discord bot disconnected");
  } else {
    try {
      await window.fahmak.startBot();
      showToast("Discord bot connected");
    } catch (err) {
      showToast(err.message || "Could not connect bot");
    }
  }
}

function getSelectedAsrMode() {
  const active = document.querySelector(".mode-option.active");
  const mode = active?.dataset.asrMode;
  return ["builtin", "local", "remote"].includes(mode) ? mode : "remote";
}

async function saveTranscriberSettings() {
  const res = await window.fahmak.saveConfig({
    asrMode: getSelectedAsrMode(),
    remoteAsrUrl: $("input-remote-url").value.trim(),
    localServerDir: $("input-local-dir").value.trim(),
    localPort: Number($("input-local-port").value) || 8907,
    localServerCommand: $("input-local-cmd").value.trim(),
  });
  state.config = res.config;
  state.activeAsrUrl = res.activeAsrUrl;
  populateConfigForm(res.config);
  showToast("Transcriber settings saved");
}

async function saveDiscordSettings() {
  const res = await window.fahmak.saveConfig({
    discordBotToken: $("input-bot-token").value.trim(),
    defaultWhisperVariant: $("select-whisper-variant").value,
    defaultModels: $("select-models").value,
    silenceGapSeconds: Number($("input-silence-gap").value) || 1.2,
    transcriptsDir: $("input-transcripts-dir").value.trim(),
    saveDebugAudio: $("input-save-debug").checked,
  });
  state.config = res.config;
  state.activeAsrUrl = res.activeAsrUrl;
  populateConfigForm(res.config);
  showToast("Bot settings saved");
}

async function saveAppSettings() {
  const res = await window.fahmak.saveConfig({
    minimizeOnClose: $("input-minimize-on-close").checked,
  });
  state.config = res.config;
  populateConfigForm(res.config);
  showToast("Settings saved");
}

async function bootstrap() {
  // Navigation
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => setActiveView(btn.dataset.view));
  });
  document.querySelectorAll("[data-jump]").forEach((btn) => {
    btn.addEventListener("click", () => setActiveView(btn.dataset.jump));
  });

  // Mode toggle
  document.querySelectorAll(".mode-option").forEach((btn) => {
    btn.addEventListener("click", () => setAsrModeUI(btn.dataset.asrMode));
  });

  // Actions
  $("top-bot-toggle").addEventListener("click", toggleBot);
  $("studio-bot-btn").addEventListener("click", toggleBot);

  const runHealth = async () => {
    const mode = getSelectedAsrMode();
    const probeUrl =
      mode === "builtin"
        ? undefined
        : mode === "local"
          ? `http://127.0.0.1:${Number($("input-local-port").value) || 8907}`
          : $("input-remote-url").value.trim();
    const health = await window.fahmak.checkAsrHealth(probeUrl || undefined);
    renderAsrHealth(health);
    showToast(health.ok ? `Transcriber online (${health.latencyMs} ms)` : "Transcriber offline");
  };

  $("top-health-btn").addEventListener("click", runHealth);
  $("studio-health-btn").addEventListener("click", runHealth);
  $("btn-test-health").addEventListener("click", runHealth);

  $("btn-save-asr").addEventListener("click", saveTranscriberSettings);
  $("btn-save-discord").addEventListener("click", saveDiscordSettings);

  $("btn-pick-server-dir").addEventListener("click", async () => {
    const picked = await window.fahmak.pickFolder("Select Local ASR Server Folder");
    if (picked) $("input-local-dir").value = picked;
  });

  $("btn-pick-transcripts-dir").addEventListener("click", async () => {
    const picked = await window.fahmak.pickFolder("Select Transcripts Output Folder");
    if (picked) $("input-transcripts-dir").value = picked;
  });

  $("btn-start-local").addEventListener("click", async () => {
    await saveTranscriberSettings();
    try {
      const proc = await window.fahmak.startLocalAsr();
      renderAsrProcess(proc);
      showToast("Starting local ASR server...");
    } catch (err) {
      showToast(err.message || "Failed to start local server");
    }
  });

  $("btn-stop-local").addEventListener("click", async () => {
    const proc = await window.fahmak.stopLocalAsr();
    renderAsrProcess(proc);
    showToast("Local ASR server stopped");
  });

  $("btn-install-public").addEventListener("click", async () => {
    await saveTranscriberSettings();
    try {
      showToast("Downloading public Whisper model...");
      const pm = await window.fahmak.installPublicModel();
      renderPublicModel(pm);
      showToast("Public model installed");
    } catch (err) {
      showToast(err.message || "Public model download failed");
    }
  });

  $("btn-remove-public").addEventListener("click", async () => {
    const pm = await window.fahmak.uninstallPublicModel();
    renderPublicModel(pm);
    showToast("Public model removed");
  });

  $("btn-toggle-token").addEventListener("click", () => {
    const input = $("input-bot-token");
    const isHidden = input.type === "password";
    input.type = isHidden ? "text" : "password";
    $("btn-toggle-token").textContent = isHidden ? "Hide" : "Show";
  });

  $("btn-refresh-transcripts").addEventListener("click", refreshTranscripts);
  $("btn-open-transcripts-folder").addEventListener("click", () =>
    window.fahmak.openTranscriptsFolder()
  );
  $("btn-copy-transcript").addEventListener("click", async () => {
    if (!state.selectedTranscriptText) return;
    await navigator.clipboard.writeText(state.selectedTranscriptText);
    showToast("Markdown copied to clipboard");
  });
  $("btn-open-transcript-file").addEventListener("click", async () => {
    if (!state.selectedTranscriptPath) return;
    const res = await window.fahmak.openFile(state.selectedTranscriptPath);
    if (res && !res.ok) {
      showToast("No default Markdown viewer found; revealed file in folder");
    }
  });

  $("btn-save-settings").addEventListener("click", saveAppSettings);
  $("btn-quit-app").addEventListener("click", () => window.fahmak.quitApp());

  $("btn-clear-logs").addEventListener("click", () => {
    $("log-well").innerHTML = "";
  });

  // Live IPC subscriptions
  window.fahmak.onBotStatus(renderBotStatus);
  window.fahmak.onAsrHealth(renderAsrHealth);
  window.fahmak.onAsrProcess(renderAsrProcess);
  window.fahmak.onPublicModel(renderPublicModel);
  window.fahmak.onLog(appendLog);
  window.fahmak.onTranscript((info) => {
    showToast(`Saved transcript: ${info.filename}`);
    refreshTranscripts();
  });

  // Initial state hydration
  const [{ config, activeAsrUrl }, botStatus, asrState, logs] = await Promise.all([
    window.fahmak.getConfig(),
    window.fahmak.getBotStatus(),
    window.fahmak.getAsrState(),
    window.fahmak.getLogs(),
  ]);

  state.config = config;
  state.activeAsrUrl = activeAsrUrl;
  populateConfigForm(config);
  renderBotStatus(botStatus);
  renderAsrHealth(asrState.health);
  renderAsrProcess(asrState.process);
  if (asrState.publicModel) renderPublicModel(asrState.publicModel);
  for (const entry of logs) appendLog(entry);
}

bootstrap();
