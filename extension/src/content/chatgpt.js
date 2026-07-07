// Content script on chatgpt.com: fetches the user's saved memories and drives
// the one-click "prompt-generated memory" flow. Runs in the page's origin, so
// cookies/session are shared automatically.
//
// NOTE: /backend-api/* are not public APIs and can change without notice.
// All access is funneled through small fetch helpers so fallbacks can be
// added in one place (see M0 in the roadmap).

(() => {
  // Guard against double injection (declared in manifest + injected on demand
  // by the popup for tabs opened before the extension was installed).
  if (window.__secureMemoryLoaded) return;
  window.__secureMemoryLoaded = true;

  const API_BASE = location.origin;

  // Conversation-JSON parsing lives in lib/conversation.js; content scripts
  // cannot use static imports, so load it dynamically (listed in
  // web_accessible_resources).
  let libPromise;
  const lib = () => (libPromise ??= import(chrome.runtime.getURL('src/lib/conversation.js')));

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function conversationIdFromUrl() {
    return location.pathname.match(/\/c\/([0-9a-f-]{8,})/i)?.[1] ?? null;
  }

  async function getAccessToken() {
    const res = await fetch(`${API_BASE}/api/auth/session`, { credentials: 'include' });
    if (!res.ok) throw new Error(`SESSION_FETCH_FAILED: HTTP ${res.status}`);
    const data = await res.json();
    if (!data?.accessToken) throw new Error('NOT_LOGGED_IN');
    return data.accessToken;
  }

  async function apiGet(path) {
    const token = await getAccessToken();
    const res = await fetch(`${API_BASE}${path}`, {
      credentials: 'include',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 404) throw new Error('ENDPOINT_CHANGED');
    if (res.status === 401 || res.status === 403) throw new Error('NOT_AUTHORIZED');
    if (!res.ok) throw new Error(`API_FETCH_FAILED: ${path} HTTP ${res.status}`);
    return res.json();
  }

  async function fetchMemories() {
    const data = await apiGet('/backend-api/memories?include_memory_entries=true');
    const rawEntries = data.memories ?? data.memory_entries ?? [];
    const entries = rawEntries.map((m) => ({
      id: m.id ?? null,
      content: m.content ?? m.memory ?? '',
      updated_at: m.updated_at ?? m.created_at ?? null,
    }));
    return { entries };
  }

  const fetchConversationById = (id) => apiGet(`/backend-api/conversation/${id}`);

  // Canvas documents ("textdocs") live outside the conversation JSON. This
  // endpoint returns the *current* version — including edits the user made in
  // the Canvas UI after generation. Response shape is unverified across
  // versions, hence the tolerant field lookup; callers fall back to the
  // create-payload parsed from the conversation when this fails.
  async function fetchTextdoc(id) {
    const data = await apiGet(`/backend-api/textdocs/${id}`);
    const content = data.content ?? data.textdoc?.content ?? data.current_version?.content ?? null;
    if (typeof content !== 'string' || !content.trim()) throw new Error('TEXTDOC_PARSE_FAILED');
    return content;
  }

  // Reads the result of the current (or given) conversation's last turn:
  // Canvas document if one was created, otherwise the plain answer text.
  async function fetchGeneratedResult(explicitId) {
    const { analyzeTurn } = await lib();
    const id = explicitId ?? conversationIdFromUrl();
    if (!id) throw new Error('NO_CONVERSATION');
    const turn = analyzeTurn(await fetchConversationById(id));
    if (!turn) throw new Error('NO_ANSWER');
    let text = turn.prose;
    let viaCanvas = false;
    if (turn.canvas) {
      viaCanvas = true;
      let canvasText = null;
      if (turn.canvas.textdocId) {
        canvasText = await fetchTextdoc(turn.canvas.textdocId).catch(() => null);
      }
      canvasText ??= turn.canvas.content;
      if (canvasText) text = canvasText;
    }
    return { text: text || null, finished: turn.finished, viaCanvas, messageId: turn.messageId };
  }

  // ---- One-click generation ------------------------------------------------
  // The popup dies as soon as it loses focus, but generating an answer takes
  // 1-2 minutes — so the send-and-wait orchestration lives here, and shared
  // state lives in chrome.storage.local so it survives page reloads and can
  // be picked up by a freshly opened popup ("resume").
  //
  // Sending is the one DOM-dependent (fragile) step: we type into ChatGPT's
  // composer and click its send button. Reading the answer back goes through
  // the conversation/textdoc APIs, which are far more stable than scraping.

  const getGenState = async () => (await chrome.storage.local.get('smGeneration')).smGeneration ?? null;
  const setGenState = (state) =>
    state ? chrome.storage.local.set({ smGeneration: state }) : chrome.storage.local.remove('smGeneration');

  function findComposer() {
    return (
      document.querySelector('#prompt-textarea') ??
      document.querySelector('div.ProseMirror[contenteditable="true"]') ??
      document.querySelector('div[contenteditable="true"]')
    );
  }

  function findSendButton() {
    return (
      document.querySelector('[data-testid="send-button"]') ??
      document.querySelector('[data-testid="composer-send-button"]') ??
      [...document.querySelectorAll('button')].find((b) =>
        /send|发送/i.test(b.getAttribute('aria-label') ?? ''),
      ) ??
      null
    );
  }

  async function sendPrompt(text) {
    const composer = findComposer();
    if (!composer) throw new Error('COMPOSER_NOT_FOUND');
    composer.focus();
    if (composer.tagName === 'TEXTAREA') {
      // React-controlled textarea: go through the prototype setter so React
      // sees the change.
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      ).set;
      setter.call(composer, text);
      composer.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      // ProseMirror contenteditable: execCommand fires the input events the
      // editor listens for. selectAll first so any draft is replaced.
      document.execCommand('selectAll', false, null);
      document.execCommand('insertText', false, text);
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const button = findSendButton();
      if (button && !button.disabled) {
        button.click();
        return;
      }
      await sleep(150);
    }
    throw new Error('SEND_BUTTON_NOT_FOUND');
  }

  async function waitForAnswer(conversationId, baselineId) {
    const deadline = Date.now() + 360_000;
    let lastText = null;
    let stable = 0;
    while (Date.now() < deadline) {
      await sleep(2500);
      let result;
      try {
        result = await fetchGeneratedResult(conversationId);
      } catch {
        continue; // answer not started yet, or transient fetch failure
      }
      if (!result.text || result.messageId === baselineId) continue;
      if (result.finished === true) return result;
      if (result.finished === null) {
        // No status metadata (schema drift): treat two consecutive identical
        // polls as "finished".
        stable = result.text === lastText ? stable + 1 : 0;
        lastText = result.text;
        if (stable >= 2) return result;
      }
    }
    throw new Error('GENERATION_TIMEOUT');
  }

  // Split so SM_GENERATE can await the state write (the popup starts polling
  // as soon as it gets the response) while the slow send-and-wait continues
  // in the background.
  async function startGeneration(prompt) {
    const startedAt = Date.now();
    // Baseline guards against reading the previous answer during the brief
    // window before our new message shows up in the conversation JSON. It is
    // stored in the state so the popup's own completion check can use it too.
    let baselineId = null;
    if (conversationIdFromUrl()) {
      try {
        const { analyzeTurn } = await lib();
        baselineId = analyzeTurn(await fetchConversationById(conversationIdFromUrl()))?.messageId ?? null;
      } catch {
        // Can't read the existing conversation — proceed with no baseline.
      }
    }
    await setGenState({
      status: 'running',
      conversationId: conversationIdFromUrl(),
      baselineMessageId: baselineId,
      startedAt,
    });
    generateMemory(prompt, baselineId, startedAt); // deliberately not awaited
  }

  async function generateMemory(prompt, baselineId, startedAt) {
    try {
      await sendPrompt(prompt);
      // Brand-new chats only get their /c/<id> URL after the first message.
      let conversationId = conversationIdFromUrl();
      const idDeadline = Date.now() + 30_000;
      while (!conversationId && Date.now() < idDeadline) {
        await sleep(1000);
        conversationId = conversationIdFromUrl();
      }
      if (!conversationId) throw new Error('NO_CONVERSATION');
      await setGenState({ status: 'running', conversationId, baselineMessageId: baselineId, startedAt });
      await waitForAnswer(conversationId, baselineId);
      await setGenState({
        status: 'done',
        conversationId,
        baselineMessageId: baselineId,
        startedAt,
        finishedAt: Date.now(),
      });
    } catch (err) {
      await setGenState({ status: 'error', error: err.message, startedAt });
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const handlers = {
      SM_FETCH_MEMORIES: fetchMemories,
      SM_FETCH_GENERATED: () => fetchGeneratedResult(msg.conversationId ?? null),
      SM_FETCH_TRANSCRIPT: async () => {
        const { extractTranscript, analyzeTurn } = await lib();
        const id = msg.conversationId ?? conversationIdFromUrl();
        if (!id) throw new Error('NO_CONVERSATION');
        const conversation = await fetchConversationById(id);
        const transcript = extractTranscript(conversation);
        if (!transcript || transcript.messages.length === 0) throw new Error('NO_ANSWER');
        // finished refers to the last turn: null (no metadata) counts as done.
        const finished = analyzeTurn(conversation)?.finished ?? true;
        return { ...transcript, finished };
      },
      SM_GENERATE: async () => {
        const existing = await getGenState();
        // A stale 'running' entry (page reloaded mid-run) must not block new
        // runs forever — only respect it within the generation timeout.
        if (existing?.status === 'running' && Date.now() - existing.startedAt < 420_000) {
          throw new Error('ALREADY_RUNNING');
        }
        if (!msg.prompt?.trim()) throw new Error('EMPTY_PROMPT');
        await startGeneration(msg.prompt);
        return { started: true };
      },
    };
    const handler = handlers[msg?.type];
    if (!handler) return undefined;
    handler()
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true; // keep the message channel open for the async response
  });
})();
