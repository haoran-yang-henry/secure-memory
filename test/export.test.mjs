import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encryptText } from '../extension/src/lib/crypto.js';
import {
  buildMemoryMarkdown,
  buildMemoryJson,
  buildGeneratedMemoryMarkdown,
  buildConversationMarkdown,
  transcriptToMarkdown,
  wrapEnvelopeMarkdown,
  parseEnvelopeFromText,
  exportFilename,
} from '../extension/src/lib/export.js';

const FAST = { iterations: 1000 };
const entries = [
  { id: 'a', content: '用户是 KIT 的学生', updated_at: '2026-07-01T00:00:00Z' },
  { id: 'b', content: 'Prefers concise answers', updated_at: null },
];

test('markdown export lists every entry', () => {
  const md = buildMemoryMarkdown(entries, { exportedAt: '2026-07-07T00:00:00Z' });
  assert.match(md, /Entry count: 2/);
  assert.match(md, /用户是 KIT 的学生/);
  assert.match(md, /Prefers concise answers/);
});

test('json export is valid JSON with all entries', () => {
  const parsed = JSON.parse(buildMemoryJson(entries));
  assert.equal(parsed.entries.length, 2);
});

test('detail options: timestamps can be omitted, ids can be included (markdown)', () => {
  const bare = buildMemoryMarkdown(entries, { includeTimestamps: false });
  assert.doesNotMatch(bare, /Updated:/);
  assert.doesNotMatch(bare, /ID:/);

  const full = buildMemoryMarkdown(entries, { includeIds: true });
  assert.match(full, /Updated: 2026-07-01T00:00:00Z/);
  assert.match(full, /ID: a/);
});

test('detail options apply to json export too', () => {
  const bare = JSON.parse(buildMemoryJson(entries, { includeTimestamps: false }));
  assert.deepEqual(Object.keys(bare.entries[0]), ['content']);

  const full = JSON.parse(buildMemoryJson(entries, { includeIds: true }));
  assert.deepEqual(Object.keys(full.entries[0]), ['id', 'content', 'updated_at']);
  // Entry b has no timestamp — the key is simply absent, not null.
  assert.deepEqual(Object.keys(full.entries[1]), ['id', 'content']);
});

test('markdown wrapper roundtrips through the parser', async () => {
  const envelope = await encryptText('secret memories', 'pw12345678', FAST);
  const md = wrapEnvelopeMarkdown(envelope);
  assert.match(md, /NOTE FOR AI AGENTS/);
  assert.match(md, /decrypt\.mjs/);
  assert.deepEqual(parseEnvelopeFromText(md), envelope);
});

test('parser accepts raw envelope JSON too', async () => {
  const envelope = await encryptText('secret', 'pw12345678', FAST);
  assert.deepEqual(parseEnvelopeFromText(JSON.stringify(envelope, null, 2)), envelope);
});

test('parser returns null for unrelated text', () => {
  assert.equal(parseEnvelopeFromText('# just a readme\n\nhello'), null);
  assert.equal(parseEnvelopeFromText('{"foo": 1}'), null);
});

test('filenames encode date, encryption, format and variant', () => {
  const date = new Date('2026-07-07T12:00:00Z');
  assert.equal(exportFilename({ encrypted: true, format: 'md', date }), 'chatgpt-memories-2026-07-07.smem.md');
  assert.equal(exportFilename({ encrypted: false, format: 'json', date }), 'chatgpt-memories-2026-07-07.json');
  assert.equal(
    exportFilename({ encrypted: true, variant: 'generated', date }),
    'chatgpt-memories-generated-2026-07-07.smem.md',
  );
});

test('generated memory document records provenance and detail level', () => {
  const doc = buildGeneratedMemoryMarkdown('- 用户是 KIT 学生\n- 喜欢 TypeScript', {
    exportedAt: '2026-07-07T00:00:00Z',
    detailLevel: '详尽',
  });
  assert.match(doc, /Prompt-Generated/);
  assert.match(doc, /Detail level: 详尽/);
  assert.match(doc, /may contain inferences/);
  assert.match(doc, /用户是 KIT 学生/);
});

test('conversation export: transcript markdown and provenance header', () => {
  const md = transcriptToMarkdown([
    { role: 'user', text: '问题' },
    { role: 'assistant', text: '回答' },
  ]);
  assert.equal(md, '## User\n\n问题\n\n## Assistant\n\n回答');

  const doc = buildConversationMarkdown(md, {
    exportedAt: '2026-07-07T00:00:00Z',
    title: '记忆整理',
    scope: 'full conversation',
  });
  assert.match(doc, /# ChatGPT Conversation Export/);
  assert.match(doc, /Conversation: 记忆整理/);
  assert.match(doc, /Scope: full conversation/);
  assert.match(doc, /## Assistant/);

  const date = new Date('2026-07-07T12:00:00Z');
  assert.equal(
    exportFilename({ encrypted: true, variant: 'conversation', date }),
    'chatgpt-memories-conversation-2026-07-07.smem.md',
  );
});

test('encrypt CLI → decrypt CLI roundtrip via SMEM_PASSWORD', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smem-'));
  const src = join(dir, 'notes.md');
  writeFileSync(src, '# Session notes\n\n机密内容 🤫');
  const env = { ...process.env, SMEM_PASSWORD: 'pw12345678' };
  const cwd = new URL('..', import.meta.url).pathname;

  execFileSync('node', ['tools/encrypt.mjs', src, '--hint', 'the usual'], { cwd, env, stdio: 'pipe' });
  const encrypted = join(dir, 'notes.smem.md');
  const out = execFileSync('node', ['tools/decrypt.mjs', encrypted], { cwd, env, encoding: 'utf8' });
  assert.equal(out, '# Session notes\n\n机密内容 🤫');
});

test('decrypt CLI works end-to-end via SMEM_PASSWORD (agent path)', async () => {
  const doc = buildMemoryMarkdown(entries);
  const envelope = await encryptText(doc, 'pw12345678', FAST);
  const dir = mkdtempSync(join(tmpdir(), 'smem-'));
  const file = join(dir, 'export.smem.md');
  writeFileSync(file, wrapEnvelopeMarkdown(envelope));

  const out = execFileSync('node', ['tools/decrypt.mjs', file], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, SMEM_PASSWORD: 'pw12345678' },
    encoding: 'utf8',
  });
  assert.equal(out, doc);
});

test('decrypt CLI exits non-zero on wrong password', async () => {
  const envelope = await encryptText('x', 'pw12345678', FAST);
  const dir = mkdtempSync(join(tmpdir(), 'smem-'));
  const file = join(dir, 'export.smem.md');
  writeFileSync(file, wrapEnvelopeMarkdown(envelope));

  assert.throws(() =>
    execFileSync('node', ['tools/decrypt.mjs', file], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, SMEM_PASSWORD: 'nope-nope' },
      stdio: 'pipe',
    }),
  );
});
