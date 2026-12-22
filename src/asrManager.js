/**
 * ASR server connection manager:
 * - Checks live /health on either a remote URL (e.g., Modal) or a local server
 * - Optionally launches and stops an external local ASR server folder selected by the user
 */

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ASRClient } from "./asrClient.js";

/**
 * Resolve how to launch an external ASR server directory across Windows and Linux/macOS.
 * Keeps all ASR implementation details outside this repository.
 */
export function resolveLocalServerSpawn({ dir, command = "", port = 8907, platform = process.platform }) {
  const cleanDir = String(dir || "").trim();
  if (!cleanDir) {
    throw new Error("Select a local ASR server folder first.");
  }
  const cleanPort = Number(port) || 8907;
  const custom = String(command || "").trim();

  if (custom) {
    return {
      command: custom,
      args: [],
      cwd: cleanDir,
      shell: true,
      display: custom,
    };
  }

  const isWin = platform === "win32";

  // 1. Check for a user-provided start script inside the external folder
  const scriptName = isWin ? "start.bat" : "start.sh";
  const scriptPath = path.join(cleanDir, scriptName);
  if (fs.existsSync(scriptPath)) {
    return isWin
      ? { command: scriptPath, args: [], cwd: cleanDir, shell: true, display: scriptName }
      : { command: "bash", args: [scriptPath], cwd: cleanDir, shell: false, display: `bash ${scriptName}` };
  }

  // 2. Check for a local Python virtual environment with uvicorn
  const venvUvicorn = isWin
    ? path.join(cleanDir, ".venv", "Scripts", "uvicorn.exe")
    : path.join(cleanDir, ".venv", "bin", "uvicorn");
  if (fs.existsSync(venvUvicorn)) {
    const args = ["api.main:app", "--host", "127.0.0.1", "--port", String(cleanPort)];
    return {
      command: venvUvicorn,
      args,
      cwd: cleanDir,
      shell: false,
      display: `${path.relative(cleanDir, venvUvicorn)} ${args.join(" ")}`,
    };
  }

  const venvPython = isWin
    ? path.join(cleanDir, ".venv", "Scripts", "python.exe")
    : path.join(cleanDir, ".venv", "bin", "python");
  if (fs.existsSync(venvPython)) {
    const args = ["-m", "uvicorn", "api.main:app", "--host", "127.0.0.1", "--port", String(cleanPort)];
    return {
      command: venvPython,
      args,
      cwd: cleanDir,
      shell: false,
      display: `${path.relative(cleanDir, venvPython)} ${args.join(" ")}`,
    };
  }

  // 3. Fallback to system Python
  const sysPython = isWin ? "python" : "python3";
  const args = ["-m", "uvicorn", "api.main:app", "--host", "127.0.0.1", "--port", String(cleanPort)];
  return {
    command: sysPython,
    args,
    cwd: cleanDir,
    shell: false,
    display: `${sysPython} ${args.join(" ")}`,
  };
}

export class ASRManager extends EventEmitter {
  constructor() {
    super();
    this.child = null;
    this.processState = {
      state: "stopped", // "stopped" | "starting" | "running" | "error"
      pid: null,
      dir: "",
      url: "",
      lastError: null,
    };
    this.lastHealth = {
      ok: false,
      url: "",
      latencyMs: null,
      whisperVariants: [],
      mock: null,
      error: "Not checked yet",
      checkedAt: null,
    };
    this._monitorTimer = null;
    this._monitorUrlProvider = null;
  }

  getProcessState() {
    return { ...this.processState };
  }

  getLastHealth() {
    return { ...this.lastHealth };
  }

  _log(level, message) {
    this.emit("log", {
      ts: new Date().toISOString(),
      level,
      source: "asr-server",
      message,
    });
  }

  _setProcessState(patch) {
    this.processState = { ...this.processState, ...patch };
    this.emit("process", this.getProcessState());
  }

  async checkHealth(url) {
    const cleanUrl = String(url || "").trim().replace(/\/+$/, "");
    if (!cleanUrl) {
      this.lastHealth = {
        ok: false,
        url: "",
        latencyMs: null,
        whisperVariants: [],
        mock: null,
        error: "No ASR server URL configured",
        checkedAt: new Date().toISOString(),
      };
      this.emit("health", this.getLastHealth());
      return this.getLastHealth();
    }

    const start = Date.now();
    try {
      const client = new ASRClient(cleanUrl);
      const data = await client.health();
      const latencyMs = Date.now() - start;
      const isCompatibleAsr =
        data !== null &&
        typeof data === "object" &&
        Array.isArray(data.whisper_variants) &&
        typeof data.mock === "boolean";

      if (!isCompatibleAsr) {
        this.lastHealth = {
          ok: false,
          url: cleanUrl,
          latencyMs,
          whisperVariants: [],
          mock: null,
          error: "Server responded to /health, but it is not a compatible ASR server.",
          checkedAt: new Date().toISOString(),
        };
      } else {
        this.lastHealth = {
          ok: true,
          url: cleanUrl,
          latencyMs,
          whisperVariants: data.whisper_variants,
          mock: data.mock,
          error: null,
          checkedAt: new Date().toISOString(),
        };
        if (this.processState.state === "starting" && this.processState.url === cleanUrl) {
          this._setProcessState({ state: "running", lastError: null });
        }
      }
    } catch (err) {
      this.lastHealth = {
        ok: false,
        url: cleanUrl,
        latencyMs: Date.now() - start,
        whisperVariants: [],
        mock: null,
        error: err.message || String(err),
        checkedAt: new Date().toISOString(),
      };
    }

    this.emit("health", this.getLastHealth());
    return this.getLastHealth();
  }

  startHealthMonitor(urlProvider, intervalMs = 15_000) {
    this.stopHealthMonitor();
    this._monitorUrlProvider = urlProvider;
    const tick = () => {
      const url = typeof this._monitorUrlProvider === "function" ? this._monitorUrlProvider() : "";
      this.checkHealth(url).catch(() => {});
    };
    tick();
    this._monitorTimer = setInterval(tick, intervalMs);
  }

  stopHealthMonitor() {
    if (this._monitorTimer) {
      clearInterval(this._monitorTimer);
      this._monitorTimer = null;
    }
  }

  async startLocal({ dir, command = "", port = 8907 }) {
    if (this.child) {
      return this.getProcessState();
    }

    const spec = resolveLocalServerSpawn({ dir, command, port });
    const url = `http://127.0.0.1:${Number(port) || 8907}`;
    this._log("info", `Launching local ASR server in ${spec.cwd}: ${spec.display}`);
    this._setProcessState({ state: "starting", pid: null, dir: spec.cwd, url, lastError: null });

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      shell: spec.shell,
      detached: process.platform !== "win32",
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
      windowsHide: true,
    });
    this.child = child;
    if (child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // Best-effort OS priority lowering; ignore if restricted by OS policy.
      }
    }
    this._setProcessState({ pid: child.pid ?? null });

    const forwardLines = (level) => (chunk) => {
      const text = chunk.toString("utf-8");
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (line) this._log(level, line);
      }
    };

    child.stdout?.on("data", forwardLines("info"));
    child.stderr?.on("data", forwardLines("info"));

    child.on("error", (err) => {
      this._log("error", `Failed to start local ASR server: ${err.message}`);
      this.child = null;
      this._setProcessState({ state: "error", pid: null, lastError: err.message });
    });

    child.on("exit", (code, signal) => {
      const wasRunning = this.child === child;
      if (wasRunning) this.child = null;
      const msg =
        code === 0 || signal === "SIGTERM" || signal === "SIGINT"
          ? "Local ASR server stopped."
          : `Local ASR server exited (code=${code ?? "null"}, signal=${signal ?? "none"}).`;
      this._log(code && code !== 0 ? "warn" : "info", msg);
      if (wasRunning) {
        this._setProcessState({
          state: code && code !== 0 ? "error" : "stopped",
          pid: null,
          lastError: code && code !== 0 ? msg : null,
        });
      }
    });

    // Probe health quickly while booting
    this._bootProbeTimer = setTimeout(() => {
      this._bootProbeTimer = null;
      this.checkHealth(url).catch(() => {});
    }, 2000);
    this._bootProbeTimer.unref?.();
    return this.getProcessState();
  }

  async stopLocal() {
    if (this._bootProbeTimer) {
      clearTimeout(this._bootProbeTimer);
      this._bootProbeTimer = null;
    }

    const child = this.child;
    if (!child) {
      this._setProcessState({ state: "stopped", pid: null, lastError: null });
      return this.getProcessState();
    }

    this._log("info", `Stopping local ASR server (pid=${child.pid})...`);
    this.child = null;

    const killTree = (signal) => {
      if (process.platform === "win32" && child.pid) {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      } else if (child.pid) {
        try {
          process.kill(-child.pid, signal);
        } catch {
          child.kill(signal);
        }
      } else {
        child.kill(signal);
      }
    };

    await new Promise((resolve) => {
      let settled = false;
      let killTimer = null;
      const done = () => {
        if (!settled) {
          settled = true;
          if (killTimer) clearTimeout(killTimer);
          child.stdout?.destroy();
          child.stderr?.destroy();
          resolve();
        }
      };

      child.once("exit", done);
      killTimer = setTimeout(() => {
        try {
          killTree("SIGKILL");
        } catch {
          // Ignore
        }
        done();
      }, 4000);

      try {
        killTree("SIGTERM");
      } catch {
        done();
      }
    });

    this._setProcessState({ state: "stopped", pid: null, lastError: null });
    return this.getProcessState();
  }
}
