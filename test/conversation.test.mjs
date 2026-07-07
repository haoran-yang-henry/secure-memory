import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractLatestAssistantText,
  latestAssistantMessage,
  analyzeTurn,
  extractTranscript,
} from '../extension/src/lib/conversation.js';

const node = (id, parent, message) => ({ id, parent, message });
const userMsg = (text) => ({
  author: { role: 'user' },
  content: { content_type: 'text', parts: [text] },
});
const assistantMsg = (...parts) => ({
  author: { role: 'assistant' },
  content: { content_type: 'text', parts },
});

test('returns the latest assistant answer, walking up from current_node', () => {
  const conversation = {
    current_node: 'n4',
    mapping: {
      n1: node('n1', null, userMsg('请整理我的记忆')),
      n2: node('n2', 'n1', assistantMsg('旧回答')),
      n3: node('n3', 'n2', userMsg('再详细一点')),
      n4: node('n4', 'n3', assistantMsg('# 记忆档案\n\n- 用户是 KIT 学生')),
    },
  };
  assert.equal(extractLatestAssistantText(conversation), '# 记忆档案\n\n- 用户是 KIT 学生');
});

test('skips reasoning/thoughts nodes and joins multi-part answers', () => {
  const conversation = {
    current_node: 'n3',
    mapping: {
      n1: node('n1', null, userMsg('提示词')),
      n2: node('n2', 'n1', assistantMsg('第一部分', '第二部分')),
      n3: node('n3', 'n2', {
        author: { role: 'assistant' },
        content: { content_type: 'thoughts', thoughts: [] },
      }),
    },
  };
  assert.equal(extractLatestAssistantText(conversation), '第一部分\n第二部分');
});

test('latestAssistantMessage exposes metadata and does not skip streaming (empty) messages', () => {
  const finished = {
    current_node: 'n2',
    mapping: {
      n1: node('n1', null, userMsg('提示词')),
      n2: node('n2', 'n1', {
        id: 'msg-2',
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: ['完整回答'] },
        status: 'finished_successfully',
        end_turn: true,
      }),
    },
  };
  assert.deepEqual(latestAssistantMessage(finished), {
    id: 'msg-2',
    text: '完整回答',
    status: 'finished_successfully',
    endTurn: true,
  });

  const streaming = {
    current_node: 'n2',
    mapping: {
      n1: node('n1', null, userMsg('提示词')),
      n2: node('n2', 'n1', {
        id: 'msg-2',
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: [''] },
        status: 'in_progress',
      }),
    },
  };
  // The streaming message itself is returned (so the poller can watch it),
  // while extractLatestAssistantText keeps walking past it.
  assert.equal(latestAssistantMessage(streaming).id, 'msg-2');
  assert.equal(latestAssistantMessage(streaming).text, '');
  assert.equal(extractLatestAssistantText(streaming), null);
});

test('analyzeTurn: plain-text turn — prose joined, finished, no canvas', () => {
  const conversation = {
    current_node: 'n3',
    mapping: {
      n0: node('n0', null, assistantMsg('上一轮的旧回答')),
      n1: node('n1', 'n0', userMsg('提示词')),
      n2: node('n2', 'n1', assistantMsg('第一段')),
      n3: node('n3', 'n2', {
        id: 'msg-3',
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: ['第二段'] },
        status: 'finished_successfully',
        end_turn: true,
      }),
    },
  };
  const turn = analyzeTurn(conversation);
  assert.equal(turn.prose, '第一段\n\n第二段');
  assert.equal(turn.canvas, null);
  assert.equal(turn.finished, true);
  assert.equal(turn.messageId, 'msg-3');
  // The previous turn's answer must not leak past the user-message boundary.
  assert.doesNotMatch(turn.prose, /旧回答/);
});

test('analyzeTurn: canvas turn — content and textdoc id extracted, updates applied', () => {
  const createPayload = JSON.stringify({
    name: 'memory-archive',
    type: 'document',
    content: '# 记忆档案\n\n- 用户是 KIT 学生\n- 占位符',
  });
  const updatePayload = JSON.stringify({
    updates: [{ pattern: '- 占位符', multiple: false, replacement: '- 喜欢 TypeScript' }],
  });
  const conversation = {
    current_node: 'n6',
    mapping: {
      n1: node('n1', null, userMsg('提示词')),
      n2: node('n2', 'n1', {
        author: { role: 'assistant' },
        recipient: 'canmore.create_textdoc',
        content: { content_type: 'code', text: createPayload },
      }),
      n3: node('n3', 'n2', {
        author: { role: 'tool', name: 'canmore.create_textdoc' },
        content: { content_type: 'text', parts: ['{"textdoc_id": "td-123", "version": 1}'] },
      }),
      n4: node('n4', 'n3', {
        author: { role: 'assistant' },
        recipient: 'canmore.update_textdoc',
        content: { content_type: 'code', text: updatePayload },
      }),
      n5: node('n5', 'n4', {
        author: { role: 'tool', name: 'canmore.update_textdoc' },
        content: { content_type: 'text', parts: ['{"textdoc_id": "td-123", "version": 2}'] },
      }),
      n6: node('n6', 'n5', {
        id: 'msg-6',
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: ['下面这份是给其他 AI 助手用的档案。'] },
        status: 'finished_successfully',
        end_turn: true,
      }),
    },
  };
  const turn = analyzeTurn(conversation);
  assert.equal(turn.finished, true);
  assert.equal(turn.canvas.textdocId, 'td-123');
  assert.equal(turn.canvas.name, 'memory-archive');
  assert.match(turn.canvas.content, /用户是 KIT 学生/);
  assert.match(turn.canvas.content, /喜欢 TypeScript/); // update applied
  assert.doesNotMatch(turn.canvas.content, /占位符/);
  assert.match(turn.prose, /下面这份/); // intro prose still available separately
});

test('analyzeTurn: not finished while a Canvas doc is still streaming (intro has status finished but end_turn false)', () => {
  const conversation = {
    current_node: 'n3',
    mapping: {
      n1: node('n1', null, userMsg('提示词')),
      n2: node('n2', 'n1', {
        id: 'msg-intro',
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: ['我会把档案整理成…'] },
        status: 'finished_successfully',
        end_turn: false,
      }),
      n3: node('n3', 'n2', {
        author: { role: 'assistant' },
        recipient: 'canmore.create_textdoc',
        // Streaming: the create payload is still incomplete JSON.
        content: { content_type: 'code', text: '{"name": "memory", "type": "document", "content": "# 记' },
      }),
    },
  };
  const turn = analyzeTurn(conversation);
  assert.equal(turn.finished, false); // must NOT report done with intro-only text
  assert.equal(turn.canvas, null);
  assert.match(turn.prose, /整理成/);
});

test('extractTranscript: ordered user/assistant messages with Canvas inlined, tool plumbing skipped', () => {
  const conversation = {
    title: '记忆整理',
    current_node: 'n6',
    mapping: {
      n1: node('n1', null, userMsg('第一问')),
      n2: node('n2', 'n1', assistantMsg('第一答')),
      n3: node('n3', 'n2', userMsg('写个文档')),
      n4: node('n4', 'n3', {
        author: { role: 'assistant' },
        recipient: 'canmore.create_textdoc',
        content: { content_type: 'code', text: '{"name": "档案", "type": "document", "content": "正文内容"}' },
      }),
      n5: node('n5', 'n4', {
        author: { role: 'tool', name: 'canmore.create_textdoc' },
        content: { content_type: 'text', parts: ['{"textdoc_id": "td-1"}'] },
      }),
      n6: node('n6', 'n5', {
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: ['写好了。'] },
        status: 'finished_successfully',
        end_turn: true,
      }),
    },
  };
  const { title, messages } = extractTranscript(conversation);
  assert.equal(title, '记忆整理');
  assert.deepEqual(
    messages.map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant', 'assistant'],
  );
  assert.equal(messages[0].text, '第一问');
  assert.match(messages[3].text, /\[Canvas document: 档案\]/);
  assert.match(messages[3].text, /正文内容/);
  assert.equal(messages[4].text, '写好了。');
});

test('analyzeTurn: returns null before the assistant has replied', () => {
  const conversation = {
    current_node: 'n1',
    mapping: { n1: node('n1', null, userMsg('刚发出的提示词')) },
  };
  assert.equal(analyzeTurn(conversation), null);
  assert.equal(analyzeTurn(null), null);
});

test('returns null when there is no assistant text or mapping is malformed', () => {
  assert.equal(extractLatestAssistantText(null), null);
  assert.equal(extractLatestAssistantText({}), null);
  assert.equal(
    extractLatestAssistantText({
      current_node: 'n1',
      mapping: { n1: node('n1', null, userMsg('只有用户消息')) },
    }),
    null,
  );
  assert.equal(
    extractLatestAssistantText({ current_node: 'missing', mapping: {} }),
    null,
  );
});
