import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ASRClient, ASRError } from "../src/asrClient.js";
import { ASRManager, resolveLocalServerSpawn } from "../src/asrManager.js";
import {
  DISCORD_BYTES_PER_SEC,
  pcm48kStereoToFloat3216k,
  pcmToWav,
  wavToFloat3216k,
} from "../src/audio.js";
import { ActuallyFahmakBot } from "../src/bot.js";
import { ConfigStore, DEFAULT_LOCAL_PORT } from "../src/configStore.js";
import { PUBLIC_MODEL_LABEL, PublicTranscriber } from "../src/publicTranscriber.js";

test("ASRClient.transcribeWav sends live=false, model params, and decodes UTF-8 NDJSON", async () => {
  let receivedBody = "";
  const server = http.createServer((req, res) => {
    if (req.url === "/transcribe" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        receivedBody = Buffer.concat(chunks).toString("utf-8");
        res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
        res.end(
          `${JSON.stringify({ model: "whisper", text: "ازيك يا باشا" })}\n` +
            `${JSON.stringify({ model: "fused", text: "ازيك يا باشا في الـ meeting", confidence: 0.96 })}\n`
        );
      });
      return;
    }
    res.writeHead(503);
    res.end("unavailable");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const client = new ASRClient(`http://127.0.0.1:${port}`);

  const wav = pcmToWav(Buffer.alloc(4800));
  const out = await client.transcribeWav(wav, {
    models: "fused",
    whisperVariant: "large",
    filename: "sample.wav",
  });

  assert.equal(out.model, "fused");
  assert.equal(out.text, "ازيك يا باشا في الـ meeting");
  assert.equal(out.confidence, 0.96);
  // Critical quality invariant: always send live=false for full rescoring
  assert.match(receivedBody, /name="live"\r\n\r\nfalse/);
  assert.match(receivedBody, /name="models"\r\n\r\nfused/);
  assert.match(receivedBody, /name="whisper_variant"\r\n\r\nlarge/);

  // Non-200 health throws ASRError
  await assert.rejects(() => client.health(), ASRError);

  await new Promise((resolve) => server.close(resolve));
});

test("pcm48kStereoToFloat3216k averages stereo channels accurately and handles unaligned tail", () => {
  // 3 stereo frames (= 1 output sample at 16 kHz): left=+16384, right=+16384 -> +0.5
  const buf = Buffer.alloc(3 * 4 + 2); // +2 stray bytes should be ignored safely
  for (let f = 0; f < 3; f += 1) {
    buf.writeInt16LE(16384, f * 4);
    buf.writeInt16LE(16384, f * 4 + 2);
  }
  const f32 = pcm48kStereoToFloat3216k(buf);
  assert.equal(f32.length, 1);
  assert.ok(Math.abs(f32[0] - 0.5) < 1e-5);

  // Opposite-phase L/R cancels to ~0
  const cancelBuf = Buffer.alloc(3 * 4);
  for (let f = 0; f < 3; f += 1) {
    cancelBuf.writeInt16LE(12000, f * 4);
    cancelBuf.writeInt16LE(-12000, f * 4 + 2);
  }
  const wav = pcmToWav(cancelBuf);
  const f32Cancel = wavToFloat3216k(wav);
  assert.equal(f32Cancel.length, 1);
  assert.ok(Math.abs(f32Cancel[0]) < 1e-5);
});

test("resolveLocalServerSpawn prioritizes start.bat/start.sh and validates empty dir", async () => {
  assert.throws(() => resolveLocalServerSpawn({ dir: "" }), /Select a local ASR server folder/i);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "af-spawn-"));
  await fs.writeFile(path.join(tmpDir, "start.bat"), "@echo off\r\n");
  await fs.writeFile(path.join(tmpDir, "start.sh"), "#!/usr/bin/env bash\n");

  const winSpec = resolveLocalServerSpawn({ dir: tmpDir, platform: "win32" });
  assert.equal(winSpec.command, path.join(tmpDir, "start.bat"));
  assert.equal(winSpec.shell, true);

  const linuxSpec = resolveLocalServerSpawn({ dir: tmpDir, platform: "linux" });
  assert.equal(linuxSpec.command, "bash");
  assert.deepEqual(linuxSpec.args, [path.join(tmpDir, "start.sh")]);

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("ASRManager starts and cleanly stops a local child process while forwarding logs", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "af-proc-"));
  const manager = new ASRManager();
  const logs = [];
  manager.on("log", (entry) => logs.push(entry.message));

  const started = await manager.startLocal({
    dir: tmpDir,
    command: `node -e "console.log('BOOT_OK'); setInterval(() => {}, 1000)"`,
    port: 8907,
  });
  assert.equal(started.state, "starting");
  assert.ok(started.pid > 0);

  // Wait briefly for stdout line
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(logs.some((m) => m.includes("BOOT_OK")));

  const stopped = await manager.stopLocal();
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.pid, null);

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("ConfigStore sanitizes invalid values, clamps ports, and recovers from corrupt JSON", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "af-cfg-edge-"));
  const cfgPath = path.join(tmpDir, "config.json");

  // Corrupt JSON falls back cleanly to env defaults
  await fs.writeFile(cfgPath, "{not-valid-json", "utf-8");
  const store = new ConfigStore(cfgPath, {
    env: { DISCORD_BOT_TOKEN: "env-tok-123", DEFAULT_WHISPER_VARIANT: "turbo" },
  });
  const recovered = await store.load();
  assert.equal(recovered.discordBotToken, "env-tok-123");
  assert.equal(recovered.defaultWhisperVariant, "turbo");
  assert.equal(recovered.localPort, DEFAULT_LOCAL_PORT);

  // Invalid enums and out-of-range numbers get clamped/reset safely
  const sanitized = await store.save({
    asrMode: "invalid-mode",
    localPort: 999999,
    silenceGapSeconds: 0.01,
    defaultWhisperVariant: "invalid",
    defaultModels: "unknown",
  });
  assert.equal(sanitized.asrMode, "remote");
  assert.equal(sanitized.localPort, 65535);
  assert.equal(sanitized.silenceGapSeconds, 0.3);
  assert.equal(sanitized.defaultWhisperVariant, "large");
  assert.equal(sanitized.defaultModels, "fused");

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("ActuallyFahmakBot transcribes turns via customTranscriber, handles errors, and saves debug WAV", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "af-bot-turn-"));
  let callCount = 0;
  const mockTranscriber = {
    async health() {
      return { ok: true, whisper_variants: [PUBLIC_MODEL_LABEL], mock: false, builtin: true };
    },
    async transcribeWav() {
      callCount += 1;
      if (callCount === 2) throw new Error("Simulated failure");
      return { text: "تمام يا فندم ready", model: PUBLIC_MODEL_LABEL, confidence: null, note: null };
    },
  };

  const bot = new ActuallyFahmakBot({
    token: "fake",
    transcriptsDir: tmpDir,
    saveDebugAudio: true,
    customTranscriber: mockTranscriber,
  });

  const session = {
    guild: {
      members: {
        cache: new Map([["u1", { displayName: "Amr" }]]),
        fetch: async () => ({ displayName: "Amr" }),
      },
    },
    models: "fused",
    whisperVariant: "large",
    turnCounter: 0,
    failedTurns: 0,
    lines: [],
    speakerCache: new Map(),
  };

  const turn = { userId: "u1", startSec: 1.5, endSec: 2.5, pcm: Buffer.alloc(DISCORD_BYTES_PER_SEC) };
  const line1 = await bot._transcribeTurn(session, turn);
  assert.equal(line1.speaker, "Amr");
  assert.equal(line1.text, "تمام يا فندم ready");
  assert.equal(session.lines.length, 1);

  const line2 = await bot._transcribeTurn(session, turn);
  assert.equal(line2, null);
  assert.equal(session.failedTurns, 1);

  const savedFiles = await fs.readdir(tmpDir);
  assert.ok(savedFiles.includes("debug_turn_0001.wav"));
  assert.ok(savedFiles.includes("debug_turn_0002.wav"));

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("PublicTranscriber recognizes installed marker and uninstalls cleanly", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "af-pub-inst-"));
  await fs.writeFile(
    path.join(tmpDir, "installed.json"),
    JSON.stringify({ modelId: "onnx-community/whisper-large-v3-turbo" }),
    "utf-8"
  );

  const pub = new PublicTranscriber(tmpDir);
  const status = await pub.init();
  assert.equal(status.installed, true);
  assert.equal(status.state, "ready");

  const health = await pub.health();
  assert.equal(health.ok, true);
  assert.equal(health.builtin, true);
  assert.deepEqual(health.whisper_variants, [PUBLIC_MODEL_LABEL]);

  const removed = await pub.uninstall();
  assert.equal(removed.installed, false);
  assert.equal(removed.state, "not_installed");
  await assert.rejects(() => pub.health(), /not installed/i);
});

test("Electron packaging config, icon, and renderer DOM IDs are consistent", async () => {
  const pkg = JSON.parse(await fs.readFile("package.json", "utf-8"));
  assert.ok(pkg.build.asarUnpack.includes("node_modules/@snazzah/davey/**"));
  assert.ok(pkg.build.asarUnpack.includes("node_modules/onnxruntime-node/**"));

  const iconBuf = await fs.readFile("build/icon.png");
  // PNG magic bytes: 89 50 4E 47
  assert.deepEqual([...iconBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  const html = await fs.readFile("electron/renderer/index.html", "utf-8");
  const appJs = await fs.readFile("electron/renderer/app.js", "utf-8");
  const referencedIds = [...appJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(referencedIds.length > 20);
  for (const id of new Set(referencedIds)) {
    assert.ok(html.includes(`id="${id}"`), `Missing DOM element id="${id}" in index.html`);
  }
});
