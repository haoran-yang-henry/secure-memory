// Parsing of ChatGPT conversation JSON (/backend-api/conversation/<id>).
// Pure module: imported statically by the popup, dynamically by the content
// script (via chrome.runtime.getURL + web_accessible_resources), and directly
// by tests.

function walkAssistantText(conversation, { requireText }) {
  const mapping = conversation?.mapping;
  if (!mapping) return null;
  let nodeId = conversation.current_node;
  while (nodeId) {
    const node = mapping[nodeId];
    if (!node) return null;
    const msg = node.message;
    if (
      msg?.author?.role === 'assistant' &&
      msg.content?.content_type === 'text' &&
      Array.isArray(msg.content.parts)
    ) {
      const text = msg.content.parts
        .filter((part) => typeof part === 'string')
        .join('\n')
        .trim();
      if (text || !requireText) {
        return {
          id: msg.id ?? nodeId,
          text,
          status: msg.status ?? null,
          endTurn: msg.end_turn ?? null,
        };
      }
    }
    nodeId = node.parent;
  }
  return null;
}

/**
 * Walk the conversation tree from current_node upward and return the text of
 * the most recent non-empty assistant message. Skips reasoning/"thoughts"
 * nodes and user messages. Returns null if none is found.
 */
export function extractLatestAssistantText(conversation) {
  return walkAssistantText(conversation, { requireText: true })?.text ?? null;
}

/**
 * Like extractLatestAssistantText, but returns the message with metadata
 * ({id, text, status, endTurn}) and does not skip still-empty (streaming)
 * messages. Used to detect when an in-flight generation has finished.
 */
export function latestAssistantMessage(conversation) {
  return walkAssistantText(conversation, { requireText: false });
}

function parseJsonLoose(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function messageRawText(msg) {
  if (typeof msg.content?.text === 'string') return msg.content.text;
  if (Array.isArray(msg.content?.parts)) {
    return msg.content.parts.filter((part) => typeof part === 'string').join('\n');
  }
  return '';
}

/**
 * Analyze the conversation's last turn (everything from current_node up to
 * the nearest user message). Canvas-aware: when the assistant wrote the
 * answer into a Canvas document (a `canmore.create_textdoc` tool call), the
 * real content is NOT in the plain message text.
 *
 * Returns null if the turn has no assistant activity yet, else:
 *   prose      — the assistant's plain-text message(s), joined
 *   canvas     — { textdocId, name, content } or null; `content` is the
 *                create payload with update patches applied best-effort
 *                (callers should prefer fetching the textdoc by id)
 *   finished   — true / false / null (null = no status metadata present)
 *   messageId  — id of the latest plain assistant message, for baselines
 */
export function analyzeTurn(conversation) {
  const mapping = conversation?.mapping;
  if (!mapping) return null;
  const proseParts = [];
  const updates = [];
  let create = null;
  let textdocId = null;
  let finished = null;
  let messageId = null;
  let latestSeen = false;
  let sawAssistant = false;

  let nodeId = conversation.current_node;
  while (nodeId) {
    const node = mapping[nodeId];
    if (!node) break;
    nodeId = node.parent;
    const msg = node.message;
    if (!msg) continue;
    const role = msg.author?.role;
    if (role === 'user') break; // reached the start of this turn
    sawAssistant = true;
    const recipient = msg.recipient ?? 'all';

    if (role === 'assistant' && recipient === 'all' && msg.content?.content_type === 'text') {
      const text = messageRawText(msg).trim();
      if (text) proseParts.unshift(text);
      if (!latestSeen) {
        // First 'all' message encountered while walking up = the latest one.
        // end_turn is authoritative: intermediate messages (e.g. the intro
        // before a Canvas tool call) carry status 'finished_successfully'
        // while the turn is still running, but end_turn stays false until
        // the turn's final message.
        latestSeen = true;
        messageId = msg.id ?? null;
        if (msg.end_turn === true) finished = true;
        else if (msg.end_turn === false) finished = false;
        else if (msg.status === 'finished_successfully') finished = true;
        else if (msg.status != null) finished = false;
      }
    } else if (role === 'assistant' && recipient === 'canmore.create_textdoc' && !create) {
      const payload = parseJsonLoose(messageRawText(msg));
      if (typeof payload?.content === 'string') {
        create = { name: payload.name ?? null, content: payload.content };
      }
    } else if (role === 'assistant' && recipient === 'canmore.update_textdoc') {
      const payload = parseJsonLoose(messageRawText(msg));
      if (Array.isArray(payload?.updates)) updates.unshift(...payload.updates);
    } else if (role === 'tool' && (msg.author?.name ?? '').startsWith('canmore')) {
      const payload = parseJsonLoose(messageRawText(msg));
      const id = payload?.textdoc_id ?? msg.metadata?.canvas?.textdoc_id ?? null;
      if (id && !textdocId) textdocId = id;
    } else if (!textdocId && msg.metadata?.canvas?.textdoc_id) {
      textdocId = msg.metadata.canvas.textdoc_id;
    }
  }
  if (!sawAssistant) return null;

  return { prose: proseParts.join('\n\n'), canvas: buildCanvas(create, textdocId, updates), finished, messageId };
}

function buildCanvas(create, textdocId, updates) {
  if (!create && !textdocId) return null;
  let content = create?.content ?? null;
  if (content) {
    for (const update of updates) {
      if (typeof update?.pattern !== 'string' || typeof update?.replacement !== 'string') continue;
      try {
        content = content.replace(
          new RegExp(update.pattern, update.multiple ? 'gms' : 'ms'),
          update.replacement,
        );
      } catch {
        // Unsupported pattern syntax — the textdoc fetch is the primary path.
      }
    }
  }
  return { textdocId, name: create?.name ?? null, content };
}

/**
 * Extract the whole conversation (the path from current_node to the root) as
 * an ordered transcript of user/assistant messages. Canvas documents are
 * inlined as assistant entries with their create payload (best-effort — the
 * live textdoc may have newer edits). Reasoning/"thoughts" and tool plumbing
 * are skipped.
 */
export function extractTranscript(conversation) {
  const mapping = conversation?.mapping;
  if (!mapping) return null;
  const messages = [];
  let nodeId = conversation.current_node;
  while (nodeId) {
    const node = mapping[nodeId];
    if (!node) break;
    nodeId = node.parent;
    const msg = node.message;
    if (!msg) continue;
    const role = msg.author?.role;
    const recipient = msg.recipient ?? 'all';
    if (role === 'user' && msg.content?.content_type === 'text') {
      const text = messageRawText(msg).trim();
      if (text) messages.unshift({ role: 'user', text });
    } else if (role === 'assistant' && recipient === 'all' && msg.content?.content_type === 'text') {
      const text = messageRawText(msg).trim();
      if (text) messages.unshift({ role: 'assistant', text });
    } else if (role === 'assistant' && recipient === 'canmore.create_textdoc') {
      const payload = parseJsonLoose(messageRawText(msg));
      if (typeof payload?.content === 'string') {
        const name = payload.name ? `: ${payload.name}` : '';
        messages.unshift({ role: 'assistant', text: `[Canvas document${name}]\n\n${payload.content}` });
      }
    }
  }
  return { title: conversation.title ?? null, messages };
}
