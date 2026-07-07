import { encryptText } from '../lib/crypto.js';
import {
  buildMemoryMarkdown,
  buildMemoryJson,
  buildGeneratedMemoryMarkdown,
  buildConversationMarkdown,
  transcriptToMarkdown,
  wrapEnvelopeMarkdown,
  exportFilename,
} from '../lib/export.js';
import { LANGS, detectLang, translate } from '../lib/i18n.js';

const $ = (id) => document.getElementById(id);
const CHATGPT_URLS = ['https://chatgpt.com/*', 'https://chat.openai.com/*'];

// ---- i18n -------------------------------------------------------------------

let LANG = detectLang();
const t = (key, ...args) => translate(LANG, key, ...args);

// Error codes thrown by the content script / this file → message keys.
const ERROR_KEYS = {
  NOT_LOGGED_IN: 'errNotLoggedIn',
  NOT_AUTHORIZED: 'errNotAuthorized',
  ENDPOINT_CHANGED: 'errEndpointChanged',
  NO_TAB: 'errNoTab',
  NO_MEMORIES: 'errNoMemories',
  NO_SELECTION: 'errNoSelection',
  NO_CONVERSATION: 'errNoConversation',
  NO_ANSWER: 'errNoAnswer',
  COMPOSER_NOT_FOUND: 'errComposer',
  SEND_BUTTON_NOT_FOUND: 'errSendButton',
  ALREADY_RUNNING: 'errAlreadyRunning',
  GENERATION_TIMEOUT: 'errTimeout',
  GENERATION_LOST: 'errLost',
};

const TEMPLATE_KEYS = { brief: 'tplBrief', standard: 'tplStandard', detailed: 'tplDetailed' };
const LEVEL_KEYS = { brief: 'lvlNameBrief', standard: 'lvlNameStandard', detailed: 'lvlNameDetailed' };

let memoriesLoaded = false;

function applyLanguage(lang) {
  LANG = LANGS.includes(lang) ? lang : 'en';
  $('lang').value = LANG;
  document.documentElement.lang = LANG;
  chrome.storage.local.set({ smLang: LANG });
  for (const el of document.querySelectorAll('[data-i18n]')) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
  $('load').textContent = t(memoriesLoaded ? 'reloadBtn' : 'loadBtn');
  $('prompt-text').value = t(TEMPLATE_KEYS[$('detail-level').value]);
  updateExportState();
  updatePasswordStrength();
}

// ---- shared helpers ----------------------------------------------------------

// Entries and generated text live only in this popup's memory while it is
// open; nothing is persisted anywhere until the user explicitly exports.
let loadedEntries = [];

function setStatus(text, kind = '') {
  const el = $('status');
  el.textContent = text;
  el.className = kind;
}

function friendlyError(raw) {
  for (const [code, key] of Object.entries(ERROR_KEYS)) {
    if (raw?.startsWith(code)) return t(key);
  }
  return t('errGeneric', raw);
}

async function findChatGPTTab() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true, url: CHATGPT_URLS });
  if (active) return active;
  const [any] = await chrome.tabs.query({ url: CHATGPT_URLS });
  return any ?? null;
}

async function sendToChatGPTTab(message) {
  const tab = await findChatGPTTab();
  if (!tab) throw new Error('NO_TAB');
  const send = () => chrome.tabs.sendMessage(tab.id, message);
  try {
    return await send();
  } catch {
    // Content script not present (tab predates install) — inject and retry.
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['src/content/chatgpt.js'] });
    return await send();
  }
}

function toBase64Utf8(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function download(filename, text) {
  const url = `data:text/markdown;charset=utf-8;base64,${toBase64Utf8(text)}`;
  return chrome.downloads.download({ url, filename, saveAs: true });
}

// Rough strength heuristic — guidance only, not enforcement beyond min length.
function passwordStrength(pw) {
  let score = 0;
  if (pw.length >= 12) score++;
  if (pw.length >= 16) score++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
  if (/\d/.test(pw)) score++;
  if (/[^a-zA-Z0-9]/.test(pw)) score++;
  if (score <= 2) return { key: 'strWeak', cls: 'weak' };
  if (score <= 4) return { key: 'strMedium', cls: 'medium' };
  return { key: 'strStrong', cls: 'strong' };
}

function updatePasswordStrength() {
  const pw = $('password').value;
  const el = $('pw-strength');
  el.hidden = pw.length === 0;
  if (pw.length === 0) return;
  const { key, cls } = passwordStrength(pw);
  el.textContent = t('strength', t(key));
  el.className = cls;
}

function validatePassword() {
  const password = $('password').value;
  if (password.length < 8) throw new Error(t('pwTooShort'));
  if (password !== $('password2').value) throw new Error(t('pwMismatch'));
  return password;
}

function updateExportState() {
  const source = $('source').value;
  let ready;
  if (source === 'saved') {
    const selected = document.querySelectorAll('#memory-list input:checked').length;
    $('count').textContent = t('selectedCount', selected, loadedEntries.length);
    ready = !$('preview').hidden && selected > 0;
  } else if (source === 'generated') {
    ready = $('gen-preview').value.trim().length > 0;
  } else {
    ready = $('conv-preview').value.trim().length > 0;
  }
  $('export-section').hidden = !ready;
}

// ---- Source 1: saved memories -------------------------------------------------

function renderPreview() {
  const list = $('memory-list');
  list.replaceChildren();
  loadedEntries.forEach((entry, i) => {
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = true;
    checkbox.dataset.index = String(i);
    checkbox.addEventListener('change', updateExportState);

    // textContent only — memory content is untrusted and must never be
    // interpreted as HTML.
    const text = document.createElement('span');
    text.textContent = entry.content;
    text.title = entry.content;

    const label = document.createElement('label');
    label.append(checkbox, text);
    const item = document.createElement('li');
    item.append(label);
    list.append(item);
  });
  $('preview').hidden = false;
  updateExportState();
}

function selectedEntries() {
  return [...document.querySelectorAll('#memory-list input:checked')].map(
    (checkbox) => loadedEntries[Number(checkbox.dataset.index)],
  );
}

async function onLoad() {
  const button = $('load');
  button.disabled = true;
  try {
    setStatus(t('stReading'));
    const result = await sendToChatGPTTab({ type: 'SM_FETCH_MEMORIES' });
    if (!result?.ok) throw new Error(result?.error ?? 'UNKNOWN');
    if (result.entries.length === 0) throw new Error('NO_MEMORIES');
    loadedEntries = result.entries;
    renderPreview();
    memoriesLoaded = true;
    button.textContent = t('reloadBtn');
    setStatus('');
  } catch (err) {
    setStatus(friendlyError(err.message), 'error');
  } finally {
    button.disabled = false;
  }
}

// ---- Source 2: prompt-generated memory ----------------------------------------

// Generation state is shared with the content script through
// chrome.storage.local ({status, conversationId, baselineMessageId,
// startedAt, ...} — never the memory text itself). It survives page reloads
// and popup closes, which is what makes "switch away, come back, popup picks
// the result right up" work.
const getGenState = async () => (await chrome.storage.local.get('smGeneration')).smGeneration ?? null;
const setGenState = (state) =>
  state ? chrome.storage.local.set({ smGeneration: state }) : chrome.storage.local.remove('smGeneration');

const GENERATION_TIMEOUT_MS = 420_000;
let generationPoll = null;

function stopGenerationPolling() {
  if (generationPoll) clearInterval(generationPoll);
  generationPoll = null;
  $('auto-generate').disabled = false;
}

function acceptGeneratedText({ text, viaCanvas, finished }, { fromPreviousRun = false } = {}) {
  $('gen-preview').value = text;
  $('gen-preview-row').hidden = false;
  $('clear-gen').hidden = false;
  updateExportState();
  const origin = viaCanvas ? t('originCanvas') : '';
  const warning = finished === false ? t('warnUnfinished') : '';
  const provenance = fromPreviousRun ? t('fromPrevious') : '';
  setStatus(t('stGenRead', text.length, origin, warning, provenance), 'ok');
}

function switchToGeneratedFlow() {
  $('source').value = 'generated';
  $('source').dispatchEvent(new Event('change'));
}

// Fetch the generated content fresh from the conversation/textdoc APIs — the
// text itself is never cached anywhere, so this also picks up any edits the
// user made in the Canvas UI after generation.
async function readGenerated(conversationId, opts = {}) {
  const result = await sendToChatGPTTab({ type: 'SM_FETCH_GENERATED', conversationId });
  if (!result?.ok) throw new Error(result?.error ?? 'UNKNOWN');
  if (!result.text) throw new Error('NO_ANSWER');
  acceptGeneratedText(result, opts);
  return result;
}

// Poll while a generation is running. Completion is detected here in the
// popup (by fetching the conversation), so it works even if the ChatGPT page
// was reloaded and the content script's own wait loop died.
function startGenerationPolling() {
  stopGenerationPolling();
  $('auto-generate').disabled = true;
  const pollStart = Date.now();
  generationPoll = setInterval(async () => {
    const state = await getGenState();
    if (!state) {
      // The content script may still be computing the baseline right after
      // SM_GENERATE returned — only report loss after a grace period.
      if (Date.now() - pollStart < 10_000) return;
      stopGenerationPolling();
      setStatus(friendlyError('GENERATION_LOST'), 'error');
      return;
    }
    if (state.status === 'error') {
      stopGenerationPolling();
      await setGenState(null);
      setStatus(friendlyError(state.error ?? 'UNKNOWN'), 'error');
      return;
    }
    if (state.conversationId) {
      try {
        const result = await sendToChatGPTTab({
          type: 'SM_FETCH_GENERATED',
          conversationId: state.conversationId,
        });
        // The baseline check keeps the previous turn's finished answer from
        // being mistaken for the new one before our message registers.
        if (
          result?.ok &&
          result.finished === true &&
          result.text &&
          result.messageId !== state.baselineMessageId
        ) {
          await setGenState({ ...state, status: 'done', finishedAt: Date.now() });
          stopGenerationPolling();
          acceptGeneratedText(result);
          return;
        }
      } catch {
        // Tab briefly unreachable — keep polling.
      }
    }
    if (state.status === 'done') {
      stopGenerationPolling();
      try {
        await readGenerated(state.conversationId);
      } catch (err) {
        setStatus(friendlyError(err.message), 'error');
      }
      return;
    }
    const elapsed = Math.round((Date.now() - state.startedAt) / 1000);
    if (Date.now() - state.startedAt > GENERATION_TIMEOUT_MS) {
      stopGenerationPolling();
      await setGenState(null);
      setStatus(friendlyError('GENERATION_TIMEOUT'), 'error');
      return;
    }
    setStatus(t('stGenerating', elapsed));
  }, 2500);
}

async function onAutoGenerate() {
  try {
    setStatus(t('stSending'));
    const result = await sendToChatGPTTab({
      type: 'SM_GENERATE',
      prompt: $('prompt-text').value,
    });
    if (!result?.ok) throw new Error(result?.error ?? 'UNKNOWN');
    startGenerationPolling();
  } catch (err) {
    setStatus(friendlyError(err.message), 'error');
  }
}

// On open, pick up whatever generation state exists: still running → resume
// the progress display; finished → read the memory content immediately.
async function resumeGeneration() {
  const state = await getGenState();
  if (!state) return;
  switchToGeneratedFlow();
  if (state.status === 'running') {
    startGenerationPolling();
  } else if (state.status === 'done') {
    try {
      await readGenerated(state.conversationId, { fromPreviousRun: true });
    } catch (err) {
      setStatus(friendlyError(err.message), 'error');
    }
  } else {
    await setGenState(null);
    setStatus(friendlyError(state.error ?? 'UNKNOWN'), 'error');
  }
}

async function onClearGenerated() {
  stopGenerationPolling();
  await setGenState(null);
  $('gen-preview').value = '';
  $('gen-preview-row').hidden = true;
  $('clear-gen').hidden = true;
  updateExportState();
  setStatus(t('stCleared'), 'ok');
}

async function onCopyPrompt() {
  await navigator.clipboard.writeText($('prompt-text').value);
  setStatus(t('stCopied'), 'ok');
}

async function onReadAnswer() {
  const button = $('read-answer');
  button.disabled = true;
  try {
    setStatus(t('stReadingConv'));
    await readGenerated(null); // null = whatever conversation the tab shows
  } catch (err) {
    setStatus(friendlyError(err.message), 'error');
  } finally {
    button.disabled = false;
  }
}

// ---- Source 3: export any conversation ----------------------------------------
// Always reads the conversation currently open in the tab (never stored
// state). While the answer is still streaming, keeps polling and updating
// the preview live until the turn finishes.

let convPoll = null;
const convMeta = { title: null };

function stopConvPolling() {
  if (convPoll) clearInterval(convPoll);
  convPoll = null;
  $('read-conv').disabled = false;
}

async function convTick() {
  const scope = $('conv-scope').value;
  let result;
  try {
    result = await sendToChatGPTTab({
      type: scope === 'full' ? 'SM_FETCH_TRANSCRIPT' : 'SM_FETCH_GENERATED',
    });
  } catch (err) {
    stopConvPolling();
    setStatus(friendlyError(err.message), 'error');
    return;
  }
  if (!result?.ok) {
    stopConvPolling();
    setStatus(friendlyError(result?.error ?? 'UNKNOWN'), 'error');
    return;
  }
  const text = scope === 'full' ? transcriptToMarkdown(result.messages) : result.text;
  if (!text) {
    stopConvPolling();
    setStatus(friendlyError('NO_ANSWER'), 'error');
    return;
  }
  convMeta.title = result.title ?? convMeta.title;
  $('conv-preview').value = text;
  $('conv-preview-row').hidden = false;
  updateExportState();
  if (result.finished === false) {
    setStatus(t('stConvStreaming', text.length));
  } else {
    stopConvPolling();
    setStatus(t('stConvDone', text.length), 'ok');
  }
}

function onReadConversation() {
  stopConvPolling();
  $('read-conv').disabled = true;
  setStatus(t('stReadingConv'));
  convTick();
  convPoll = setInterval(convTick, 2500);
}

// ---- export -------------------------------------------------------------------

async function onExport() {
  const button = $('export');
  button.disabled = true;
  try {
    const encrypted = $('encrypt').checked;
    const password = encrypted ? validatePassword() : null;
    const source = $('source').value;
    const exportedAt = new Date().toISOString();

    let doc;
    let filename;
    let summary;
    if (source === 'generated') {
      const text = $('gen-preview').value.trim();
      if (!text) throw new Error('NO_ANSWER');
      const detailLevel = t(LEVEL_KEYS[$('detail-level').value]);
      doc = buildGeneratedMemoryMarkdown(text, { exportedAt, detailLevel });
      filename = exportFilename({ encrypted, variant: 'generated' });
      summary = t('expGenerated', detailLevel);
    } else if (source === 'conversation') {
      const text = $('conv-preview').value.trim();
      if (!text) throw new Error('NO_ANSWER');
      const scope = $('conv-scope').value === 'full' ? 'full conversation' : 'latest answer';
      doc = buildConversationMarkdown(text, { exportedAt, scope, title: convMeta.title });
      filename = exportFilename({ encrypted, variant: 'conversation' });
      summary = t('expConversation');
    } else {
      const entries = selectedEntries();
      if (entries.length === 0) throw new Error('NO_SELECTION');
      const format = $('format').value;
      const meta = {
        exportedAt,
        includeTimestamps: $('inc-time').checked,
        includeIds: $('inc-id').checked,
      };
      doc = format === 'json' ? buildMemoryJson(entries, meta) : buildMemoryMarkdown(entries, meta);
      filename = exportFilename({ encrypted, format });
      summary = t('expMemories', entries.length);
    }

    let fileText = doc;
    if (encrypted) {
      setStatus(t('stEncrypting'));
      const hint = $('hint').value.trim();
      const envelope = await encryptText(doc, password, hint ? { hint } : {});
      fileText = wrapEnvelopeMarkdown(envelope);
    }

    await download(filename, fileText);
    // Clear only after the download actually succeeded (a canceled Save As
    // dialog rejects) so the resume pointer isn't lost on failure.
    if (source === 'generated') await setGenState(null);
    setStatus(`${summary}${t(encrypted ? 'sufEncrypted' : 'sufPlain')}`, 'ok');
  } catch (err) {
    setStatus(friendlyError(err.message), 'error');
  } finally {
    button.disabled = false;
    updateExportState();
  }
}

// ---- wiring -------------------------------------------------------------------

$('load').addEventListener('click', onLoad);
$('auto-generate').addEventListener('click', onAutoGenerate);
$('read-answer').addEventListener('click', onReadAnswer);
$('copy-prompt').addEventListener('click', onCopyPrompt);
$('clear-gen').addEventListener('click', onClearGenerated);
$('read-conv').addEventListener('click', onReadConversation);
$('export').addEventListener('click', onExport);
$('gen-preview').addEventListener('input', updateExportState);
$('conv-preview').addEventListener('input', updateExportState);
$('password').addEventListener('input', updatePasswordStrength);
$('encrypt').addEventListener('change', () => {
  $('crypto-fields').hidden = !$('encrypt').checked;
});
$('toggle-all').addEventListener('click', () => {
  const boxes = [...document.querySelectorAll('#memory-list input')];
  const allChecked = boxes.every((box) => box.checked);
  for (const box of boxes) box.checked = !allChecked;
  updateExportState();
});
$('source').addEventListener('change', () => {
  const source = $('source').value;
  $('saved-flow').hidden = source !== 'saved';
  $('generated-flow').hidden = source !== 'generated';
  $('conversation-flow').hidden = source !== 'conversation';
  if (source !== 'conversation') stopConvPolling();
  updateExportState();
});
$('detail-level').addEventListener('change', () => {
  $('prompt-text').value = t(TEMPLATE_KEYS[$('detail-level').value]);
});
$('lang').addEventListener('change', () => applyLanguage($('lang').value));

(async () => {
  const stored = (await chrome.storage.local.get('smLang')).smLang;
  applyLanguage(stored ?? detectLang());
  await resumeGeneration();
})();
