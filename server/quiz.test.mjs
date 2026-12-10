import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConversation,
  createUnit,
  createQuizSession,
  freshDb,
} from './db.mjs';
import {
  getExistingQuizSession,
  quizQuestionIsStale,
  quizSessionIsStale,
} from './quiz.mjs';

test('quiz question is stale when its source chunks no longer exist', () => {
  const db = freshDb(join(tmpdir(), `quiz-stale-${Date.now()}.db`));
  const conversationId = createConversation(db, { title: 'stale quiz' });
  const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
  const session = createQuizSession(db, {
    unitId,
    nodeId: 'context-and-rag',
    questions: [
      {
        id: 'qq_stale',
        ordinal: 0,
        type: 'concept',
        public: { id: 'qq_stale', index: 1, total: 1, question: '什么是 RAG？' },
        internal: { answer_key: ['检索增强生成'] },
        sourceChunkIds: ['chk_missing'],
      },
    ],
  });

  assert.equal(quizQuestionIsStale(db, 'qq_stale'), true);
  assert.equal(quizSessionIsStale(db, session), true);
  assert.equal(getExistingQuizSession(db, unitId), null);
  assert.equal(
    db.prepare('SELECT status FROM quiz_sessions WHERE id = ?').get(session.id).status,
    'stale',
  );
  db.close();
});
