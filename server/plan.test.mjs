import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addPlanItem,
  createConversation,
  createUnit,
  getActiveGoal,
  getConversationGoal,
  getPlanItems,
  getPlanState,
  openDb,
  switchGoal,
  today,
  updatePlanItem,
} from './db.mjs';
import { runTurn } from './agent.mjs';

function withoutLlm() {
  const previous = {
    harness: process.env.HARNESS_MODE,
    llm: process.env.LLM_MODE,
  };
  delete process.env.HARNESS_MODE;
  delete process.env.LLM_MODE;
  return () => {
    if (previous.harness === undefined) delete process.env.HARNESS_MODE;
    else process.env.HARNESS_MODE = previous.harness;
    if (previous.llm === undefined) delete process.env.LLM_MODE;
    else process.env.LLM_MODE = previous.llm;
  };
}

test('plan generation uses window goal and confirms a scheme with goal-scoped replacement', async () => {
  const restore = withoutLlm();
  const db = openDb(':memory:');
  try {
    const goal = switchGoal(db, { text: '两周搞懂 RAG', dailyMinutes: 20 }).goal;
    const conversationId = createConversation(db, { title: 'RAG 窗口' });
    const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });

    const generated = await runTurn(db, { unitId, userText: '帮我制定学习计划' });
    assert.equal(generated.phase, 'plan');
    assert.match(generated.answer, /方案 A/);

    const state = getPlanState(db, conversationId);
    assert.equal(state.proposal.schemes.length, 3);
    assert.equal(state.proposal.goal_id, goal.id);
    for (const scheme of state.proposal.schemes) {
      assert.equal(scheme.items.length, 7);
      assert.ok(scheme.items.every((item) => item.target_minutes === 20));
    }

    addPlanItem(db, {
      date: today(),
      activity: '旧的 RAG 计划',
      targetMinutes: 20,
      goalId: goal.id,
    });
    const done = addPlanItem(db, {
      date: today(),
      activity: '已完成的 RAG 计划',
      targetMinutes: 20,
      goalId: goal.id,
    });
    updatePlanItem(db, done.id, { status: 'done' });

    const selected = await runTurn(db, { unitId, userText: '选 B' });
    assert.equal(selected.phase, 'plan');
    assert.match(selected.answer, /已按方案 B/);

    const items = getPlanItems(db, { range: 'all', goalId: goal.id });
    assert.equal(items.filter((item) => item.status === 'planned').length, 7);
    assert.ok(items.some((item) => item.id === done.id && item.status === 'done'));
    assert.ok(!items.some((item) => item.activity === '旧的 RAG 计划'));
    assert.equal(getPlanState(db, conversationId).proposal, null);
  } finally {
    db.close();
    restore();
  }
});

test('plan generation asks for a goal before generating when the window has none', async () => {
  const restore = withoutLlm();
  const db = openDb(':memory:');
  try {
    const conversationId = createConversation(db, { title: '无目标窗口' });
    const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });

    const result = await runTurn(db, { unitId, userText: '帮我制定学习计划' });
    assert.equal(result.phase, 'plan');
    assert.match(result.answer, /目标/);
    assert.equal(getPlanState(db, conversationId).proposal, null);
  } finally {
    db.close();
    restore();
  }
});

test('explicit goal switch in a window updates that snapshot and leaves old windows alone', async () => {
  const restore = withoutLlm();
  const db = openDb(':memory:');
  try {
    switchGoal(db, { text: '搞懂 RAG', dailyMinutes: 20 });
    const convA = createConversation(db, { title: 'RAG 窗口' });
    const convB = createConversation(db, { title: '旧窗口 B' });
    const unitA = createUnit(db, { conversationId: convA, nodeId: 'context-and-rag' });

    const result = await runTurn(db, {
      unitId: unitA,
      userText: '我现在不学 RAG 了，我要准备面试',
    });
    assert.equal(result.phase, 'goal');
    assert.equal(result.goal.text, '准备面试');
    assert.equal(getActiveGoal(db).text, '准备面试');
    assert.equal(getConversationGoal(db, convA).text, '准备面试');
    assert.equal(getConversationGoal(db, convB).text, '搞懂 RAG');

    const convC = createConversation(db, { title: '新窗口' });
    assert.equal(getConversationGoal(db, convC).text, '准备面试');
  } finally {
    db.close();
    restore();
  }
});

test('rejecting a plan item asks why first, then applies an alternative after confirmation', async () => {
  const restore = withoutLlm();
  const db = openDb(':memory:');
  try {
    const goal = switchGoal(db, { text: '搞懂 RAG', dailyMinutes: 20 }).goal;
    const conversationId = createConversation(db, { title: '计划窗口' });
    const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
    const item = addPlanItem(db, {
      date: today(),
      activity: '读 RAG 第 1 章',
      targetMinutes: 20,
      goalId: goal.id,
    });

    const ask = await runTurn(db, { unitId, userText: '我不想做读 RAG 第 1 章' });
    assert.equal(ask.phase, 'plan');
    assert.match(ask.answer, /为什么/);
    assert.ok(getPlanState(db, conversationId).pending_rejection);

    const offer = await runTurn(db, { unitId, userText: '太难了' });
    assert.equal(offer.phase, 'plan');
    assert.match(offer.answer, /1\./);
    assert.ok(getPlanState(db, conversationId).pending_alternatives);
    assert.equal(
      getPlanItems(db, { range: 'all', goalId: goal.id }).find((row) => row.id === item.id).activity,
      '读 RAG 第 1 章',
    );

    const confirmed = await runTurn(db, { unitId, userText: '选1' });
    assert.equal(confirmed.phase, 'plan');
    const updated = getPlanItems(db, { range: 'all', goalId: goal.id }).find((row) => row.id === item.id);
    assert.notEqual(updated.activity, '读 RAG 第 1 章');
    assert.equal(updated.target_minutes, 20);
    assert.equal(getPlanState(db, conversationId).pending_alternatives, null);
  } finally {
    db.close();
    restore();
  }
});
