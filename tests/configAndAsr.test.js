import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ASRManager, resolveLocalServerSpawn } from "../src/asrManager.js";
import { DISCORD_BYTES_PER_SEC, pcmToWav, wavToFloat3216k } from "../src/audio.js";
import { ConfigStore, getActiveAsrUrl, listTranscripts } from "../src/configStore.js";
import { PublicTranscriber, computePoliteThreadCount } from "../src/publicTranscriber.js";

test("ConfigStore saves, loads, sanitizes, and resolves active ASR URL", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "af-config-"));
  const cfgPath = path.join(tmpDir, "config.json");
  const store = new ConfigStore(cfgPath, { env: {} });

  const initial = await store.load();
  assert.equal(initial.asrMode, "remote");
  assert.equal(getActiveAsrUrl(initial), "http://127.0.0.1:8907");

  const updated = await store.save({
    asrMode: "remote",
    remoteAsrUrl: "https://example.modal.run///",
    defaultWhisperVariant: "turbo",
    localPort: 9001,
  });
  assert.equal(updated.remoteAsrUrl, "https://example.modal.run");
  assert.equal(getActiveAsrUrl(updated), "https://example.modal.run");

  const localCfg = await store.save({ asrMode: "local" });
  assert.equal(getActiveAsrUrl(localCfg), "http://127.0.0.1:9001");

  const builtinCfg = await store.save({ asrMode: "builtin" });
  assert.equal(getActiveAsrUrl(builtinCfg), "builtin://whisper-large-v3-turbo");

  const reloaded = await store.load();
  assert.equal(reloaded.defaultWhisperVariant, "turbo");
  assert.equal(reloaded.asrMode, "builtin");

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("resolveLocalServerSpawn detects venv uvicorn and custom command across platforms", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "af-srv-"));

  // Custom command takes precedence
  const custom = resolveLocalServerSpawn({
    dir: tmpDir,
    command: "python run_server.py",
    port: 8080,
  });
  assert.equal(custom.command, "python run_server.py");
  assert.equal(custom.shell, true);

  // Linux .venv/bin/uvicorn detection
  const unixBin = path.join(tmpDir, ".venv", "bin");
  await fs.mkdir(unixBin, { recursive: true });
  await fs.writeFile(path.join(unixBin, "uvicorn"), "");
  const unixSpec = resolveLocalServerSpawn({ dir: tmpDir, port: 8123, platform: "linux" });
  assert.equal(unixSpec.command, path.join(unixBin, "uvicorn"));
  assert.deepEqual(unixSpec.args, ["api.main:app", "--host", "127.0.0.1", "--port", "8123"]);

  // Windows .venv/Scripts/uvicorn.exe detection
  const winScripts = path.join(tmpDir, ".venv", "Scripts");
  await fs.mkdir(winScripts, { recursive: true });
  await fs.writeFile(path.join(winScripts, "uvicorn.exe"), "");
  const winSpec = resolveLocalServerSpawn({ dir: tmpDir, port: 8123, platform: "win32" });
  assert.equal(winSpec.command, path.join(winScripts, "uvicorn.exe"));

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("ASRManager.checkHealth reports online status, variants, and offline errors", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, whisper_variants: ["large", "turbo"], mock: false }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const manager = new ASRManager();

  const healthy = await manager.checkHealth(`http://127.0.0.1:${port}`);
  assert.equal(healthy.ok, true);
  assert.deepEqual(healthy.whisperVariants, ["large", "turbo"]);
  assert.equal(healthy.mock, false);
  assert.equal(typeof healthy.latencyMs, "number");

  await new Promise((resolve) => server.close(resolve));

  const offline = await manager.checkHealth(`http://127.0.0.1:${port}`);
  assert.equal(offline.ok, false);
  assert.ok(offline.error);
});

test("ASRManager.checkHealth rejects unrelated apps that return generic /health JSON", async () => {
  const otherApp = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => otherApp.listen(0, "127.0.0.1", resolve));
  const { port } = otherApp.address();
  const manager = new ASRManager();

  const result = await manager.checkHealth(`http://127.0.0.1:${port}`);
  assert.equal(result.ok, false);
  assert.match(result.error, /not a compatible ASR server/i);

  await new Promise((resolve) => otherApp.close(resolve));
});

test("listTranscripts returns only .md files sorted newest first", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "af-md-"));
  await fs.writeFile(path.join(tmpDir, "20261221_older.md"), "# Old", "utf-8");
  await new Promise((r) => setTimeout(r, 25));
  await fs.writeFile(path.join(tmpDir, "20261221_newer.md"), "# New", "utf-8");
  await fs.writeFile(path.join(tmpDir, "debug_turn_0001.wav"), Buffer.alloc(44));

  const files = await listTranscripts(tmpDir);
  assert.deepEqual(
    files.map((f) => f.filename),
    ["20261221_newer.md", "20261221_older.md"]
  );

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("wavToFloat3216k downsamples 48kHz stereo WAV to 16kHz mono float32", () => {
  const pcm = Buffer.alloc(DISCORD_BYTES_PER_SEC); // 1.0s at 48kHz stereo
  const wav = pcmToWav(pcm);
  const f32 = wavToFloat3216k(wav);
  assert.equal(f32.length, 16_000);
});

test("PublicTranscriber reports not_installed by default and rejects health until installed", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "af-pub-"));
  const pub = new PublicTranscriber(tmpDir);
  const status = await pub.init();
  assert.equal(status.installed, false);
  assert.equal(status.state, "not_installed");
  await assert.rejects(() => pub.health(), /not installed/i);
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("computePoliteThreadCount caps CPU threads to half cores (max 4, min 1)", () => {
  assert.equal(computePoliteThreadCount(1), 1);
  assert.equal(computePoliteThreadCount(2), 1);
  assert.equal(computePoliteThreadCount(4), 2);
  assert.equal(computePoliteThreadCount(8), 4);
  assert.equal(computePoliteThreadCount(16), 4);
});
