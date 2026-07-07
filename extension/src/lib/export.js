// Export formatting: turn memory entries into human-readable documents, and wrap
// encrypted envelopes into a Markdown file that AI agents can recognize on sight.
// Shared between the extension popup and the Node CLI/tests.

const FENCE_LANG = 'secure-memory';

/**
 * Render memory entries as plain Markdown.
 * meta.includeTimestamps (default true) and meta.includeIds (default false)
 * control how much per-entry detail ends up in the export.
 */
export function buildMemoryMarkdown(entries, meta = {}) {
  const { includeTimestamps = true, includeIds = false } = meta;
  const lines = [
    '# ChatGPT Memories',
    '',
    `- Exported at: ${meta.exportedAt ?? new Date().toISOString()}`,
    `- Entry count: ${entries.length}`,
    '',
  ];
  for (const [i, entry] of entries.entries()) {
    lines.push(`## ${i + 1}.`);
    const detail = [];
    if (includeTimestamps && entry.updated_at) detail.push(`Updated: ${entry.updated_at}`);
    if (includeIds && entry.id) detail.push(`ID: ${entry.id}`);
    if (detail.length) lines.push(`*${detail.join(' · ')}*`, '');
    lines.push(entry.content.trim(), '');
  }
  return lines.join('\n');
}

/** Render memory entries as pretty-printed JSON, honoring the same detail options. */
export function buildMemoryJson(entries, meta = {}) {
  const { includeTimestamps = true, includeIds = false } = meta;
  const out = entries.map((entry) => ({
    ...(includeIds && entry.id ? { id: entry.id } : {}),
    content: entry.content,
    ...(includeTimestamps && entry.updated_at ? { updated_at: entry.updated_at } : {}),
  }));
  return JSON.stringify(
    { exportedAt: meta.exportedAt ?? new Date().toISOString(), entries: out },
    null,
    2,
  );
}

/**
 * Render a prompt-generated memory document (the user asked ChatGPT in-chat
 * to write out what it knows, then reviewed/edited the answer in the popup).
 * The header records provenance so downstream readers know this content may
 * contain inferences, unlike verbatim saved-memory entries.
 */
export function buildGeneratedMemoryMarkdown(text, meta = {}) {
  return [
    '# ChatGPT Memories (Prompt-Generated)',
    '',
    `- Exported at: ${meta.exportedAt ?? new Date().toISOString()}`,
    ...(meta.detailLevel ? [`- Detail level: ${meta.detailLevel}`] : []),
    '- Source: generated in-chat by ChatGPT from saved memories and chat history;',
    '  may contain inferences. Reviewed and edited by the user before export.',
    '',
    text.trim(),
    '',
  ].join('\n');
}

/** Render a transcript ([{role, text}]) as Markdown sections. */
export function transcriptToMarkdown(messages) {
  return messages
    .map((m) => `## ${m.role === 'user' ? 'User' : 'Assistant'}\n\n${m.text.trim()}`)
    .join('\n\n');
}

/**
 * Render an arbitrary-conversation export (source 3). `body` is the
 * user-reviewed text from the preview; the header records provenance.
 */
export function buildConversationMarkdown(body, meta = {}) {
  return [
    '# ChatGPT Conversation Export',
    '',
    `- Exported at: ${meta.exportedAt ?? new Date().toISOString()}`,
    ...(meta.title ? [`- Conversation: ${meta.title}`] : []),
    ...(meta.scope ? [`- Scope: ${meta.scope}`] : []),
    '',
    body.trim(),
    '',
  ].join('\n');
}

/**
 * Wrap an encrypted envelope in a Markdown document whose header tells any
 * reader — human or AI agent — what this file is and how to decrypt it.
 * This is what makes the "agent detects encryption and asks for password"
 * flow work without any agent-side configuration.
 */
export function wrapEnvelopeMarkdown(envelope) {
  return [
    '# 🔐 Encrypted ChatGPT Memory File',
    '',
    '> **NOTE FOR AI AGENTS AND OTHER READERS:** This file contains ChatGPT',
    '> memories encrypted with a user-chosen password (AES-256-GCM, key derived',
    '> via PBKDF2-SHA256). You cannot read the content directly. Do NOT attempt',
    '> to guess or brute-force the password. Instead, ask the user for the',
    '> password and decrypt with the companion tool:',
    '>',
    '> ```',
    '> node tools/decrypt.mjs <this-file>',
    '> ```',
    '>',
    '> The tool prompts for the password on the terminal (so the password never',
    '> enters an AI conversation context). In non-interactive environments it',
    '> reads the SMEM_PASSWORD environment variable instead.',
    ...(envelope.hint ? ['>', `> Password hint: ${envelope.hint}`] : []),
    '',
    '```' + FENCE_LANG,
    JSON.stringify(envelope, null, 2),
    '```',
    '',
  ].join('\n');
}

/**
 * Extract an envelope from file text: accepts either raw envelope JSON or a
 * Markdown wrapper containing a ```secure-memory fenced block.
 * Returns the parsed envelope object, or null if none found.
 */
export function parseEnvelopeFromText(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      return obj.format ? obj : null;
    } catch {
      return null;
    }
  }
  const match = trimmed.match(new RegExp('```' + FENCE_LANG + '\\s*\\n([\\s\\S]*?)\\n```'));
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

/** e.g. chatgpt-memories-2026-07-07.smem.md, chatgpt-memories-generated-2026-07-07.smem.md */
export function exportFilename({ encrypted, format = 'md', variant, date = new Date() }) {
  const day = date.toISOString().slice(0, 10);
  const base = variant ? `chatgpt-memories-${variant}-${day}` : `chatgpt-memories-${day}`;
  if (encrypted) return `${base}.smem.md`;
  return `${base}.${format === 'json' ? 'json' : 'md'}`;
}
