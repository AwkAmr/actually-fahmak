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
    `# Actually Fahmak — #${channelName}`,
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

const ARABIC_RE = /[\u0600-\u06FF]/;

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderInlineMarkdown(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])_([^_]+)_(?=[\s).,!?]|$)/g, "$1<em>$2</em>");
}

/**
 * Wrap embedded Latin/English runs inside Arabic RTL speech with <bdi dir="ltr">
 * so code-switched sentences flow right-to-left without scrambling English words.
 */
function formatBilingualSpeech(rawText) {
  const trimmed = rawText.trim();
  if (!ARABIC_RE.test(trimmed)) {
    return { dir: "ltr", lang: "en", html: escapeHtml(trimmed) };
  }
  const latinRe = /([A-Za-z0-9][A-Za-z0-9._:/+-]*(?:\s+[A-Za-z0-9][A-Za-z0-9._:/+-]*)*)/g;
  let html = "";
  let lastIndex = 0;
  for (const match of trimmed.matchAll(latinRe)) {
    const start = match.index;
    if (start > lastIndex) {
      html += escapeHtml(trimmed.slice(lastIndex, start));
    }
    html += `<bdi dir="ltr">${escapeHtml(match[0])}</bdi>`;
    lastIndex = start + match[0].length;
  }
  if (lastIndex < trimmed.length) {
    html += escapeHtml(trimmed.slice(lastIndex));
  }
  return { dir: "rtl", lang: "ar", html };
}

/**
 * Compile a saved Actually Fahmak Markdown transcript into safe HTML with
 * proper RTL Arabic + embedded LTR English rendering.
 * @param {string} markdown
 * @returns {string}
 */
export function renderTranscriptHtml(markdown) {
  const out = [];
  const metaRows = [];

  const flushMeta = () => {
    if (metaRows.length > 0) {
      out.push(`<div class="md-meta">${metaRows.join("")}</div>`);
      metaRows.length = 0;
    }
  };

  for (const rawLine of String(markdown || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flushMeta();
      continue;
    }

    if (line.startsWith("# ")) {
      flushMeta();
      out.push(`<h3 class="md-h1">${renderInlineMarkdown(escapeHtml(line.slice(2)))}</h3>`);
      continue;
    }
    if (line.startsWith("## ")) {
      flushMeta();
      out.push(`<h4 class="md-h2">${renderInlineMarkdown(escapeHtml(line.slice(3)))}</h4>`);
      continue;
    }

    // Speaker turn: - `[00:12]` **Amr:** text...
    const turnMatch = line.match(/^-\s*`\[([^\]]+)\]`\s*\*\*([^*]+?):\*\*\s*(.+)$/);
    if (turnMatch) {
      flushMeta();
      const [, ts, speaker, spoken] = turnMatch;
      const speech = formatBilingualSpeech(spoken);
      out.push(
        `<div class="md-turn">` +
          `<div class="md-turn-head">` +
            `<span class="md-turn-ts">${escapeHtml(ts)}</span>` +
            `<strong class="md-turn-speaker">${escapeHtml(speaker)}</strong>` +
          `</div>` +
          `<p class="md-turn-text" dir="${speech.dir}" lang="${speech.lang}">${speech.html}</p>` +
        `</div>`
      );
      continue;
    }

    // Metadata bullet: - **Date:** ...
    const metaMatch = line.match(/^-\s*\*\*([^*]+?):\*\*\s*(.+)$/);
    if (metaMatch) {
      const [, key, val] = metaMatch;
      metaRows.push(
        `<div class="md-meta-row"><strong>${escapeHtml(key)}:</strong> ${renderInlineMarkdown(escapeHtml(val))}</div>`
      );
      continue;
    }

    flushMeta();
    const hasArabic = ARABIC_RE.test(line);
    out.push(
      `<p class="md-p" dir="${hasArabic ? "rtl" : "ltr"}"${hasArabic ? ' lang="ar"' : ""}>` +
        `${renderInlineMarkdown(escapeHtml(line))}` +
      `</p>`
    );
  }

  flushMeta();
  return out.join("\n");
}
