import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createConversation,
  createQuizSession,
  createUnit,
  openDb,
} from './db.mjs';
import {
  getExistingQuizSession,
  quizQuestionIsStale,
  quizSessionIsStale,
  scoreQuizAnswer,
  validateQuizPayload,
} from './quiz.mjs';
import { route } from './mock-llm.mjs';

const CHUNK = {
  chunk_id: 'chk_rag_1',
  material_id: 'mat_rag',
  material_title: 'RAG 与知识库',
  chapter: '第 2 章 RAG 基础',
  section: '2.2 检索增强生成',
  page: 18,
  text: 'RAG 先从材料里检索相关片段，再把片段放进上下文，让模型基于片段回答，并给出引用。',
};

function rawQuestion(type, question, sourceIds = ['chk_rag_1']) {
  return {
    type,
    question,
    business_context: '学习搭子在准备业务方案',
    source_chunk_ids: sourceIds,
    answer_key: ['关键点一', '关键点二'],
    rubric: { anchors: ['0 分', '1 分', '2 分', '3 分', '4 分', '5 分'] },
    understanding_rationale: '需要理解检索流程而不是照抄原文',
  };
}

test('quick practice route and quick quiz validation support mixed material and general questions', () => {
  const quickRoute = route('开始快速陪练');
  assert.equal(quickRoute.phase, 'quiz');
  assert.equal(quickRoute.startAssessment, true);
  assert.equal(quickRoute.quizKind, 'quick');
  assert.equal(route('开始测验').quizKind, 'deep');

  const materialQuestions = validateQuizPayload(
    {
      questions: [
        rawQuestion('concept', '请解释 RAG 和普通问答的区别。'),
        rawQuestion('business', '客户想在客服里用 RAG，你会建议先做哪一步？'),
        rawQuestion('metrics', '上线前怎么验收 RAG 的回答质量？看哪些指标？'),
      ],
    },
    [CHUNK],
    { kind: 'quick' },
  );
  assert.equal(materialQuestions.length, 3);
  assert.ok(materialQuestions.every((question) => question.public.total === 3));
  assert.ok(materialQuestions.every((question) => question.public.source_type === 'material'));
  assert.deepEqual(
    materialQuestions.map((question) => question.type).sort(),
    ['business', 'concept', 'metrics'],
  );

  const generalQuestions = validateQuizPayload(
    {
      questions: [
        rawQuestion('concept', '请解释大模型上下文窗口的作用。', []),
        rawQuestion('tradeoff', '方案 A 和方案 B 怎么选？请比较收益和代价。', []),
        rawQuestion('cost_risk', '做 AI 应用的主要成本和失败风险是什么？', []),
      ],
    },
    [],
    { kind: 'quick' },
  );
  assert.ok(generalQuestions.every((question) => question.public.source_type === 'general'));
  assert.equal(generalQuestions[0].public.source_label.material_title, '通识题');
  assert.deepEqual(generalQuestions[0].sourceChunkIds, []);

  assert.throws(
    () =>
      validateQuizPayload(
        {
          questions: [
            rawQuestion('concept', '请解释 RAG 和普通问答的区别。'),
            rawQuestion('concept', '请解释 RAG 和普通问答的区别。'),
            rawQuestion('metrics', '上线前怎么验收 RAG 的回答质量？看哪些指标？'),
          ],
        },
        [CHUNK],
        { kind: 'quick' },
      ),
    /duplicate type/,
  );

  assert.throws(
    () =>
      validateQuizPayload(
        {
          questions: [
            rawQuestion('concept', '请解释 RAG 和普通问答的区别。', []),
            rawQuestion('business', '客户想在客服里用 RAG，你会建议先做哪一步？', []),
            rawQuestion('metrics', '上线前怎么验收 RAG 的回答质量？看哪些指标？', []),
          ],
        },
        [CHUNK],
        { kind: 'quick' },
      ),
    /source chunk/,
  );
});

test('quick sessions keep their kind and general questions are not stale', async () => {
  const db = openDb(':memory:');
  try {
    const conversationId = createConversation(db, { title: '快速陪练' });
    const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
    const makeQuestion = (id, general) => ({
      id,
      ordinal: 0,
      type: 'concept',
      public: {
        id,
        index: 1,
        total: 3,
        type: 'concept',
        type_label: '概念理解',
        question: '请解释 RAG 和普通问答的区别。',
        source_type: general ? 'general' : 'material',
        source_label: general ? { material_title: '通识题' } : { material_title: 'RAG 与知识库' },
      },
      internal: { answer_key: ['检索增强生成', '引用'] },
      sourceChunkIds: general ? [] : ['chk_missing'],
    });

    const quick = createQuizSession(db, {
      unitId,
      nodeId: 'context-and-rag',
      kind: 'quick',
      questions: [makeQuestion('qq_quick_1', true)],
    });
    const deep = createQuizSession(db, {
      unitId,
      nodeId: 'context-and-rag',
      questions: [makeQuestion('qq_deep_1', false)],
    });
    assert.equal(quick.kind, 'quick');
    assert.equal(deep.kind, 'deep');
    assert.equal(getExistingQuizSession(db, unitId, 'quick').id, quick.id);
    assert.equal(getExistingQuizSession(db, unitId, 'deep'), null);

    assert.equal(quizQuestionIsStale(db, 'qq_quick_1'), false);
    assert.equal(quizSessionIsStale(db, quick), false);
    assert.equal(quizQuestionIsStale(db, 'qq_deep_1'), true);

    const skipped = await scoreQuizAnswer(db, {
      questionId: 'qq_quick_1',
      answer: '跳过',
    });
    assert.equal(skipped.draft.band, 'skipped');
    assert.equal(skipped_source_empty(skipped), true);
  } finally {
    db.close();
  }
});

function skipped_source_empty(scored) {
  return Array.isArray(scored.source_chunks) && scored.source_chunks.length === 0;
}
