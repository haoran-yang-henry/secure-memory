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
const $ = (id) => document.getElementById(id);
const CHATGPT_URLS = ['https://chatgpt.com/*', 'https://chat.openai.com/*'];

const ERROR_MESSAGES = {
  NOT_LOGGED_IN: '未检测到 ChatGPT 登录状态，请先在该标签页登录。',
  NOT_AUTHORIZED: 'ChatGPT 拒绝了请求，请刷新页面并重新登录后重试。',
  ENDPOINT_CHANGED: 'ChatGPT 接口可能已变更，请检查插件是否有新版本。',
  NO_TAB: '请先打开 chatgpt.com 再操作。',
  NO_MEMORIES: '你的账号目前没有已保存的记忆。',
  NO_SELECTION: '请至少勾选一条记忆。',
  NO_CONVERSATION: '当前 ChatGPT 标签页不在具体对话中，请打开你发送提示词的那个对话。',
  NO_ANSWER: '在当前对话中没有找到 ChatGPT 的回答，请等回答生成完毕后重试。',
  COMPOSER_NOT_FOUND: '没有找到 ChatGPT 输入框，页面可能已改版；请改用下方手动方式。',
  SEND_BUTTON_NOT_FOUND: '没有找到发送按钮，页面可能已改版；请改用下方手动方式。',
  ALREADY_RUNNING: '已有一次生成在进行中，请等它完成。',
  GENERATION_TIMEOUT: '等待回答超时；如果对话里其实已生成完毕，请用手动方式读取。',
  GENERATION_LOST: '生成状态丢失（页面可能刷新过）；如果对话里已有回答，请用手动方式读取。',
};

// Prompt templates per detail level. All three forbid speculation — generated
// memory is the one source that can hallucinate, so the guardrail lives in
// the prompt itself and the preview stays editable before export. They also
// forbid Canvas: plain in-chat text is what our reader parses most reliably
// (Canvas is handled too, but as a fallback).
const NO_CANVAS = '请直接在对话中以纯文本 Markdown 回答，不要使用 Canvas（画布/文档）功能。';
const TEMPLATES = {
  brief:
    '请根据你对我的所有了解（包括已保存的记忆和我们的历史对话），以要点形式列出关于我的关键事实。' +
    `只写你有把握的信息，不要推测，不要编造。${NO_CANVAS}`,
  standard:
    '请根据你对我的所有了解（包括已保存的记忆和我们的历史对话），整理一份关于我的记忆档案，按以下分类组织：' +
    '背景；工作与学习；技术栈与工具偏好；当前项目与目标；沟通与回答偏好。' +
    `每条独立成行，只写有依据的信息，不要推测。${NO_CANVAS}`,
  detailed:
    '请根据你对我的所有了解（包括已保存的记忆和我们的历史对话），写一份尽可能详细的个人记忆档案，供其他 AI 助手快速了解我。' +
    '按分类组织：背景；工作与学习；技术栈与工具偏好；当前项目与目标；沟通与回答偏好；其他值得记住的细节。' +
    '每一条在末尾标注来源（已保存的记忆，或来自哪类对话）和置信度（高/中/低）。' +
    `不确定的信息必须明确标注，不要编造。${NO_CANVAS}`,
};
const LEVEL_LABELS = { brief: '简要', standard: '标准', detailed: '详尽' };

// Entries and generated text live only in this popup's memory while it is
// open; nothing is persisted anywhere until the user explicitly exports.
let loadedEntries = [];

function setStatus(text, kind = '') {
  const el = $('status');
  el.textContent = text;
  el.className = kind;
}

function friendlyError(raw) {
  for (const [code, msg] of Object.entries(ERROR_MESSAGES)) {
    if (raw?.startsWith(code)) return msg;
  }
  return `操作失败：${raw}`;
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
  if (score <= 2) return { label: '弱：建议 12 位以上并混合大小写、数字、符号', cls: 'weak' };
  if (score <= 4) return { label: '中：可以更长或加入更多字符种类', cls: 'medium' };
  return { label: '强', cls: 'strong' };
}

function updatePasswordStrength() {
  const pw = $('password').value;
  const el = $('pw-strength');
  el.hidden = pw.length === 0;
  if (pw.length === 0) return;
  const { label, cls } = passwordStrength(pw);
  el.textContent = `强度：${label}`;
  el.className = cls;
}

function validatePassword() {
  const password = $('password').value;
  if (password.length < 8) throw new Error('密码至少需要 8 位。');
  if (password !== $('password2').value) throw new Error('两次输入的密码不一致。');
  return password;
}

function updateExportState() {
  const source = $('source').value;
  let ready;
  if (source === 'saved') {
    const selected = document.querySelectorAll('#memory-list input:checked').length;
    $('count').textContent = `已选 ${selected} / ${loadedEntries.length} 条`;
    ready = !$('preview').hidden && selected > 0;
  } else if (source === 'generated') {
    ready = $('gen-preview').value.trim().length > 0;
  } else {
    ready = $('conv-preview').value.trim().length > 0;
  }
  $('export-section').hidden = !ready;
}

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
    setStatus('正在读取 ChatGPT 记忆…');
    const result = await sendToChatGPTTab({ type: 'SM_FETCH_MEMORIES' });
    if (!result?.ok) throw new Error(result?.error ?? 'UNKNOWN');
    if (result.entries.length === 0) throw new Error('NO_MEMORIES');
    loadedEntries = result.entries;
    renderPreview();
    button.textContent = '重新读取';
    setStatus('');
  } catch (err) {
    setStatus(friendlyError(err.message), 'error');
  } finally {
    button.disabled = false;
  }
}

// Generation state is shared with the content script through
// chrome.storage.local ({status, conversationId, startedAt, ...} — never the
// memory text itself). It survives page reloads and popup closes, which is
// what makes "switch away, come back, popup picks the result right up" work.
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
  const origin = viaCanvas ? '，来自 Canvas 文档' : '';
  const warning = finished === false ? '；注意：回答可能尚未生成完毕' : '';
  const provenance = fromPreviousRun ? '（来自之前的一键生成，不需要可点「清除生成结果」）' : '';
  setStatus(`已读取生成的记忆（${text.length} 字${origin}）${warning}${provenance}，可编辑删减后导出。`, 'ok');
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
    setStatus(`ChatGPT 正在生成…（已等待 ${elapsed} 秒）`);
  }, 2500);
}

async function onAutoGenerate() {
  try {
    setStatus('正在发送提示词…');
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
  setStatus('已清除生成结果。', 'ok');
}

async function onReadAnswer() {
  const button = $('read-answer');
  button.disabled = true;
  try {
    setStatus('正在读取当前对话…');
    await readGenerated(null); // null = whatever conversation the tab shows
  } catch (err) {
    setStatus(friendlyError(err.message), 'error');
  } finally {
    button.disabled = false;
  }
}

// ---- Source 3: export any conversation --------------------------------------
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
  const text = scope === 'full' ? transcriptToMarkdown(result.transcript ?? result.messages) : result.text;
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
    setStatus(`回答生成中，实时更新预览…（${text.length} 字）`);
  } else {
    stopConvPolling();
    setStatus(`已读取对话内容（${text.length} 字），可编辑删减后导出。`, 'ok');
  }
}

function onReadConversation() {
  stopConvPolling();
  $('read-conv').disabled = true;
  setStatus('正在读取当前对话…');
  convTick();
  convPoll = setInterval(convTick, 2500);
}

async function onCopyPrompt() {
  await navigator.clipboard.writeText($('prompt-text').value);
  setStatus('提示词已复制，请粘贴到 ChatGPT 对话中发送。', 'ok');
}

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
      const detailLevel = LEVEL_LABELS[$('detail-level').value];
      doc = buildGeneratedMemoryMarkdown(text, { exportedAt, detailLevel });
      filename = exportFilename({ encrypted, variant: 'generated' });
      summary = `已导出对话生成的记忆（${detailLevel}）`;
      await setGenState(null); // exported — stop resurrecting this run on open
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
      summary = `已导出 ${entries.length} 条记忆`;
    }

    let fileText = doc;
    if (encrypted) {
      setStatus('正在加密（约 1 秒）…');
      const hint = $('hint').value.trim();
      const envelope = await encryptText(doc, password, hint ? { hint } : {});
      fileText = wrapEnvelopeMarkdown(envelope);
    }

    await download(filename, fileText);
    setStatus(`${summary}${encrypted ? '（已加密）' : '（明文）'}。`, 'ok');
  } catch (err) {
    setStatus(friendlyError(err.message), 'error');
  } finally {
    button.disabled = false;
  }
}

$('load').addEventListener('click', onLoad);
$('auto-generate').addEventListener('click', onAutoGenerate);
$('read-answer').addEventListener('click', onReadAnswer);
$('copy-prompt').addEventListener('click', onCopyPrompt);
$('export').addEventListener('click', onExport);
$('gen-preview').addEventListener('input', updateExportState);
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
  const generated = $('source').value === 'generated';
  $('saved-flow').hidden = generated;
  $('generated-flow').hidden = !generated;
  updateExportState();
});
$('detail-level').addEventListener('change', () => {
  $('prompt-text').value = TEMPLATES[$('detail-level').value];
});

$('prompt-text').value = TEMPLATES[$('detail-level').value];
resumeGeneration();
