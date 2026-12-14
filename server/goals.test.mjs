import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addPendingPlanChange,
  addPlanItem,
  confirmPlanChange,
  createConversation,
  createQuizSession,
  createUnit,
  getActiveGoal,
  getConversationGoal,
  getUnitContext,
  listLearningGoals,
  openDb,
  switchGoal,
  today,
} from './db.mjs';

function quizQuestion(id) {
  return {
    id,
    ordinal: 0,
    type: 'concept',
    public: { id, index: 1, total: 1, question: '什么是 RAG？' },
    internal: { answer_key: ['检索增强生成'] },
    sourceChunkIds: [],
  };
}

test('switching goal archives the old goal and isolates conversation snapshots', () => {
  const db = openDb(':memory:');
  try {
    const first = switchGoal(db, { text: '搞懂 RAG', dailyMinutes: 20 }).goal;

    const convA = createConversation(db, { title: 'RAG 窗口' });
    const convB = createConversation(db, { title: '另一个旧窗口' });
    const unitA = createUnit(db, { conversationId: convA, nodeId: 'context-and-rag' });
    const unitB = createUnit(db, { conversationId: convB, nodeId: 'context-and-rag' });

    assert.equal(getUnitContext(db, unitA).goal.goal_id, first.id);
    assert.equal(getUnitContext(db, unitB).goal.goal_id, first.id);
    const oldPlan = addPlanItem(db, {
      date: today(),
      activity: 'RAG 计划',
      targetMinutes: 20,
      goalId: first.id,
    });

    const switched = switchGoal(db, {
      text: '准备面试',
      dailyMinutes: 30,
      conversationId: convA,
    });
    assert.equal(switched.goal.text, '准备面试');
    assert.equal(switched.goal.daily_minutes, 30);
    assert.equal(switched.archived.id, first.id);

    const goals = listLearningGoals(db);
    const archived = goals.find((goal) => goal.id === first.id);
    assert.equal(archived.status, 'archived');
    assert.ok(archived.archived_at);
    assert.equal(archived.text, '搞懂 RAG');
    assert.equal(getActiveGoal(db).id, switched.goal.id);

    assert.equal(getConversationGoal(db, convA).goal_id, switched.goal.id);
    assert.equal(getConversationGoal(db, convA).text, '准备面试');

    const ctxB = getUnitContext(db, unitB);
    assert.equal(ctxB.goal.goal_id, first.id);
    assert.equal(ctxB.goal.text, '搞懂 RAG');
    assert.deepEqual(
      ctxB.plan.map((item) => item.id),
      [oldPlan.id],
    );

    const ctxA = getUnitContext(db, unitA);
    assert.equal(ctxA.goal.goal_id, switched.goal.id);
    assert.equal(ctxA.plan.length, 0);

    const convC = createConversation(db, { title: '新面试窗口' });
    assert.equal(getConversationGoal(db, convC).goal_id, switched.goal.id);
  } finally {
    db.close();
  }
});

test('quiz sessions and plan changes bind to the conversation goal snapshot', () => {
  const db = openDb(':memory:');
  try {
    const first = switchGoal(db, { text: '搞懂 RAG', dailyMinutes: 20 }).goal;
    const conversationId = createConversation(db, { title: 'RAG 窗口' });
    const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });

    const session1 = createQuizSession(db, {
      unitId,
      nodeId: 'context-and-rag',
      questions: [quizQuestion('qq_goal_1')],
    });
    assert.equal(session1.goal_id, first.id);

    const switched = switchGoal(db, {
      text: '准备面试',
      dailyMinutes: 20,
      conversationId,
    });

    const session2 = createQuizSession(db, {
      unitId,
      nodeId: 'context-and-rag',
      questions: [quizQuestion('qq_goal_2')],
    });
    assert.equal(session2.goal_id, switched.goal.id);
    assert.equal(
      db.prepare('SELECT goal_id FROM quiz_sessions WHERE id = ?').get(session1.id).goal_id,
      first.id,
    );

    const requestId = addPendingPlanChange(db, {
      unitId,
      change: {
        action: 'add',
        date: today(),
        activity: '面试复习',
        target_minutes: 10,
      },
    });
    const confirmed = confirmPlanChange(db, requestId);
    assert.equal(confirmed.item.goal_id, switched.goal.id);
  } finally {
    db.close();
  }
});
