/**
 * Markdown transcript formatting and Discord message preview builder.
 */

export function formatTimestamp(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  if (hours > 0) {
    return `${pad(hours)}:${pad(minutes)}:${pad(secs)}`;
  }
  return `${pad(minutes)}:${pad(secs)}`;
}

function formatDateLocal(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

export function formatMarkdown({
  channelName,
  startedAt,
  lines,
  models,
  whisperVariant,
  durationSec,
}) {
  const speakers = [...new Set(lines.map((l) => l.speaker))].sort();
  const header = [
    `# Meeting Transcript — #${channelName}`,
    "",
    `- **Date:** ${formatDateLocal(startedAt)}`,
    `- **Duration:** ${formatTimestamp(durationSec)}`,
    `- **Speakers (${speakers.length}):** ${speakers.length ? speakers.join(", ") : "None detected"}`,
    `- **ASR Pipeline:** \`${models}\` (\`whisper_variant=${whisperVariant}\`)`,
    "",
    "## Transcript",
    "",
  ];

  const body = lines
    .filter((l) => l.text && l.text.trim())
    .map((l) => `- \`[${formatTimestamp(l.startSec)}]\` **${l.speaker}:** ${l.text.trim()}`);

  if (body.length === 0) {
    body.push("_No speech was transcribed._");
  }

  return `${[...header, ...body].join("\n")}\n`;
}

export function buildDiscordPreview(lines, maxChars = 1600) {
  if (!lines.length) {
    return "_No speech was transcribed._";
  }

  const out = [];
  let used = 0;
  for (const line of lines) {
    const entry = `\`[${formatTimestamp(line.startSec)}]\` **${line.speaker}:** ${line.text}`;
    if (used + entry.length + 1 > maxChars) {
      const remaining = lines.length - out.length;
      out.push(`… _(+${remaining} more turns in the attached \`.md\` file)_`);
      break;
    }
    out.push(entry);
    used += entry.length + 1;
  }
  return out.join("\n");
}
