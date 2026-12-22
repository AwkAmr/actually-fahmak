import assert from "node:assert/strict";
import test from "node:test";

import { PermissionFlagsBits, InteractionContextType } from "discord.js";

import { ASRError, parseNdjsonResponse } from "../src/asrClient.js";
import { DISCORD_BYTES_PER_SEC, pcmDurationSec, pcmToWav } from "../src/audio.js";
import { ActuallyFahmakBot, BOT_DISPLAY_NAME, buildSlashCommands } from "../src/bot.js";
import {
  buildDiscordPreview,
  formatMarkdown,
  formatTimestamp,
  renderTranscriptHtml,
} from "../src/transcript.js";

test("pcmToWav writes valid 48kHz stereo 16-bit WAV header", () => {
  const pcm = Buffer.alloc(DISCORD_BYTES_PER_SEC); // 1.0s of silence
  const wav = pcmToWav(pcm);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt16LE(22), 2); // stereo
  assert.equal(wav.readUInt32LE(24), 48_000); // 48 kHz
  assert.equal(wav.readUInt32LE(40), DISCORD_BYTES_PER_SEC);
  assert.equal(wav.length, 44 + DISCORD_BYTES_PER_SEC);
  assert.equal(pcmDurationSec(pcm.length), 1.0);
});

test("parseNdjsonResponse prefers fused result and preserves Arabic-English text", () => {
  const body = [
    JSON.stringify({ model: "artst", text: "هنراجع البروجكت", confidence: null }),
    JSON.stringify({ model: "whisper", text: "هنراجع الـ project", confidence: 0.91 }),
    JSON.stringify({ model: "fused", text: "هنراجع الـ project الجاي", confidence: 0.94 }),
  ].join("\n");

  const res = parseNdjsonResponse(body, "fused");
  assert.equal(res.model, "fused");
  assert.equal(res.text, "هنراجع الـ project الجاي");
  assert.equal(res.confidence, 0.94);
});

test("parseNdjsonResponse throws ASRError when all models fail", () => {
  const body = JSON.stringify({ model: "fused", error: "Fusion failed." });
  assert.throws(() => parseNdjsonResponse(body), ASRError);
});

test("formatMarkdown and buildDiscordPreview format bilingual lines cleanly", () => {
  const lines = [
    { startSec: 12, endSec: 18, speaker: "Amr", text: "هنراجع الـ deployment النهاردة" },
    { startSec: 75, endSec: 82, speaker: "Seif", text: "تمام خلصت الـ API test" },
  ];
  const md = formatMarkdown({
    channelName: "standup",
    startedAt: new Date(2026, 11, 21, 14, 0),
    lines,
    models: "fused",
    whisperVariant: "large",
    durationSec: 120,
  });

  assert.match(md, /# Actually Fahmak — #standup/);
  assert.match(md, /`\[00:12\]` \*\*Amr:\*\* هنراجع الـ deployment النهاردة/);
  assert.match(md, /`\[01:15\]` \*\*Seif:\*\* تمام خلصت الـ API test/);
  assert.equal(formatTimestamp(3661), "01:01:01");

  const preview = buildDiscordPreview(lines, 60);
  assert.match(preview, /\(\+1 more turns/);
});

test("buildSlashCommands restricts commands to Administrators in guilds by default", () => {
  const cmds = buildSlashCommands();
  assert.deepEqual(
    cmds.map((c) => c.name),
    ["record", "stop", "status"]
  );
  for (const cmd of cmds) {
    assert.equal(cmd.default_member_permissions, PermissionFlagsBits.Administrator.toString());
    assert.deepEqual(cmd.contexts, [InteractionContextType.Guild]);
  }
});

test("ActuallyFahmakBot rejects missing token cleanly", async () => {
  const bot = new ActuallyFahmakBot({ token: "" });
  assert.equal(bot.getStatus().name, BOT_DISPLAY_NAME);
  await assert.rejects(() => bot.start(), /token is missing/i);
  assert.equal(bot.getStatus().state, "error");
});

test("renderTranscriptHtml compiles Markdown, sets RTL on Arabic turns, isolates English bdi, and escapes HTML", () => {
  const md = [
    "# Actually Fahmak — #general",
    "",
    "- **Date:** 2026-12-22 05:00",
    "- **ASR Pipeline:** `fused` (`whisper_variant=large`)",
    "",
    "## Transcript",
    "",
    "- `[00:12]` **Amr:** هنراجع الـ deployment النهاردة <script>alert(1)</script>",
    "- `[00:25]` **Seif:** All tests passed cleanly",
  ].join("\n");

  const html = renderTranscriptHtml(md);
  assert.match(html, /<h3 class="md-h1">Actually Fahmak — #general<\/h3>/);
  assert.match(html, /<strong>Date:<\/strong> 2026-12-22 05:00/);
  assert.match(html, /<code>fused<\/code>/);
  assert.match(html, /<h4 class="md-h2">Transcript<\/h4>/);
  // Arabic turn gets dir="rtl" lang="ar" with embedded English wrapped in <bdi dir="ltr">
  assert.match(html, /<p class="md-turn-text" dir="rtl" lang="ar">هنراجع الـ <bdi dir="ltr">deployment<\/bdi> النهاردة/);
  // Pure English turn stays dir="ltr"
  assert.match(html, /<p class="md-turn-text" dir="ltr" lang="en">All tests passed cleanly<\/p>/);
  // Script tag is escaped safely without breaking HTML entities
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;<bdi dir="ltr">script<\/bdi>&gt;/);
});
