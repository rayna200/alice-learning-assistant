import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConversation,
  createUnit,
  freshDb,
  updateUnitMode,
} from './db.mjs';
import { runTurn } from './agent.mjs';

test('quiz mode allows casual chat and only starts a quiz on explicit start', async () => {
  const previous = process.env.HARNESS_MODE;
  delete process.env.HARNESS_MODE;
  const db = freshDb(join(tmpdir(), `agent-chat-in-quiz-${Date.now()}.db`));
  try {
    const conversationId = createConversation(db, { title: 'chat in quiz mode' });
    const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
    updateUnitMode(db, unitId, 'quiz');

    const chat = await runTurn(db, { unitId, userText: '你好，先聊两句' });
    assert.equal(chat.phase, 'chat');
    assert.equal(chat.active_question, null);
    assert.notEqual(chat.agent.action, 'error');

    const start = await runTurn(db, { unitId, userText: '开始测验' });
    assert.equal(start.phase, 'quiz');
    assert.equal(start.active_question, null);
    assert.equal(start.agent.action, 'error');
  } finally {
    db.close();
    if (previous === undefined) delete process.env.HARNESS_MODE;
    else process.env.HARNESS_MODE = previous;
  }
});
