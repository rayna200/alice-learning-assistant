import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConversation,
  createUnit,
  getPendingQuizTopics,
  openDb,
  updateUnitMode,
  switchGoal,
} from './db.mjs';
import { createUploadedMaterial } from './kb/store.mjs';
import { processNextIngestRun } from './kb/ingest.mjs';
import { createFakeEmbeddingProvider, vectorToBuffer } from './kb/embed.mjs';
import {
  buildFallbackQuizTopics,
  createQuizTopics,
  detectQuizTopicAction,
  validateQuizTopics,
} from './quiz.mjs';
import { runTurn } from './agent.mjs';

const MD = `# RAG 与知识库

RAG 先从材料里检索相关片段，再把片段放进上下文，让模型基于片段回答，并给出引用。

## 2.1 切块

工程上按文档结构切分，再在节内递归切分。长节需要 overlap，避免边界处的语义丢失。

## 2.2 检索链路

检索增强生成先从材料里检索相关片段，再把片段放进上下文。检索质量取决于 chunk 切分和 embedding。

## 2.3 覆盖率

材料内回答必须带引用；材料外必须明确说没讲；部分覆盖要让用户缩小问题。阈值要用标注集校准。
`;

function fixedProvider(dim = 1024, version = 'fake-1024-v1') {
  const vector = new Float32Array(dim);
  vector[0] = 1;
  return {
    kind: 'fake',
    model: 'fake',
    dim,
    version,
    async embed(texts) {
      return (Array.isArray(texts) ? texts : [texts]).map(() => vector);
    },
    async embedOne() {
      return vector;
    },
    async health() {
      return true;
    },
  };
}

async function seedIngested(db) {
  const dir = await mkdtemp(join(tmpdir(), 'quiz-topics-'));
  const buffer = Buffer.from(MD, 'utf8');
  const hash = createHash('sha256').update(buffer).digest('hex');
  const storedPath = join(dir, `${hash}.md`);
  await writeFile(storedPath, buffer);
  createUploadedMaterial(db, {
    id: 'mat_topics',
    title: 'RAG 与知识库',
    filename: 'rag.md',
    format: 'md',
    sizeBytes: buffer.length,
    textChars: MD.length,
    contentHash: hash,
    storedPath,
  });
  const result = await processNextIngestRun(db, createFakeEmbeddingProvider({ dim: 1024 }));
  assert.equal(result.ok, true);
  const chunks = db.prepare('SELECT id FROM chunks').all();
  for (const chunk of chunks) {
    const vector = new Float32Array(1024);
    vector[0] = 1;
    db.prepare('UPDATE chunk_embeddings SET vector = ? WHERE chunk_id = ?').run(
      vectorToBuffer(vector),
      chunk.id,
    );
  }
}

function withoutLlm() {
  const previous = { harness: process.env.HARNESS_MODE, llm: process.env.LLM_MODE };
  delete process.env.HARNESS_MODE;
  delete process.env.LLM_MODE;
  return () => {
    if (previous.harness === undefined) delete process.env.HARNESS_MODE;
    else process.env.HARNESS_MODE = previous.harness;
    if (previous.llm === undefined) delete process.env.LLM_MODE;
    else process.env.LLM_MODE = previous.llm;
  };
}

const CHUNKS = [
  {
    chunk_id: 'chk_1',
    material_id: 'mat_1',
    material_title: 'RAG 与知识库',
    chapter_title: '第 2 章',
    section_title: '2.1 切块',
    page: 10,
    text: 'chunk 切分...',
  },
  {
    chunk_id: 'chk_2',
    material_id: 'mat_1',
    material_title: 'RAG 与知识库',
    chapter_title: '第 2 章',
    section_title: '2.2 检索',
    page: 12,
    text: '检索...',
  },
  {
    chunk_id: 'chk_3',
    material_id: 'mat_1',
    material_title: 'RAG 与知识库',
    chapter_title: '第 2 章',
    section_title: '2.3 覆盖率',
    page: 14,
    text: '覆盖率...',
  },
];

test('fallback quiz topics still produce 3-5 distinct topics for long section titles', () => {
  const longTitle =
    '第 10 页：文档解析后，需要将其切分成小块（Chunk），以便进行向量化（Embedding）。分块质量直接影响检索效果。';
  const topics = buildFallbackQuizTopics([
    {
      chunk_id: 'chk_long',
      material_id: 'mat_long',
      material_title: 'RAG 与知识库',
      chapter: '第 2 章',
      section: longTitle,
      page: 10,
      text: 'chunk',
    },
  ]);
  assert.ok(topics.length >= 3 && topics.length <= 5);
  assert.equal(new Set(topics.map((topic) => topic.title)).size, topics.length);
  assert.ok(topics.every((topic) => topic.sourceChunkIds[0] === 'chk_long'));
});

test('quiz topics validation requires 3-5 grounded topics with unique titles', () => {
  const topics = validateQuizTopics(
    {
      topics: [
        { title: 'chunk 切分', summary: '切块大小和 overlap', source_chunk_ids: ['chk_1'] },
        { title: '检索链路', summary: '混合检索和重排', source_chunk_ids: ['chk_2'] },
        { title: '覆盖率校准', summary: 'full/partial/zero 判定', source_chunk_ids: ['chk_3'] },
        { title: '引用校验', summary: '引用必须来自命中片段', source_chunk_ids: ['chk_2'] },
      ],
    },
    CHUNKS,
  );
  assert.equal(topics.length, 4);
  assert.ok(topics.every((topic) => topic.id.startsWith('qt_')));
  assert.deepEqual(topics[0].sourceChunkIds, ['chk_1']);

  assert.throws(
    () =>
      validateQuizTopics(
        {
          topics: [
            { title: 'A考点', summary: '...', source_chunk_ids: ['chk_1'] },
            { title: 'B考点', summary: '...', source_chunk_ids: ['chk_2'] },
          ],
        },
        CHUNKS,
      ),
    /3-5 topics/,
  );
  assert.throws(
    () =>
      validateQuizTopics(
        {
          topics: [
            { title: '重复考点', summary: '...', source_chunk_ids: ['chk_1'] },
            { title: '重复考点', summary: '...', source_chunk_ids: ['chk_2'] },
            { title: 'C考点', summary: '...', source_chunk_ids: ['chk_3'] },
          ],
        },
        CHUNKS,
      ),
    /duplicate topic/,
  );
  assert.throws(
    () =>
      validateQuizTopics(
        {
          topics: [
            { title: 'A考点', summary: '...', source_chunk_ids: ['chk_missing'] },
            { title: 'B考点', summary: '...', source_chunk_ids: ['chk_2'] },
            { title: 'C考点', summary: '...', source_chunk_ids: ['chk_3'] },
          ],
        },
        CHUNKS,
      ),
    /source chunk/,
  );
});

test('deep quiz first returns a pending topic list that can be refreshed or cancelled', async () => {
  const restore = withoutLlm();
  const db = openDb(':memory:');
  try {
    await seedIngested(db);
    switchGoal(db, { text: '搞懂 RAG', dailyMinutes: 20 });
    const conversationId = createConversation(db, { title: '深度测验' });
    const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
    updateUnitMode(db, unitId, 'quiz');

    const created = await createQuizTopics(db, {
      unit: { id: unitId, node_id: 'context-and-rag' },
      nodeId: 'context-and-rag',
      profile: {},
      goal: { goal_id: null, text: '搞懂 RAG' },
    });
    assert.ok(created.topics.length >= 3 && created.topics.length <= 5);
    assert.equal(created.materialId, 'mat_topics');
    assert.equal(created.source, 'fallback');

    const start = await runTurn(db, {
      unitId,
      userText: '开始测验',
      embeddingProvider: fixedProvider(),
    });
    assert.equal(start.phase, 'quiz');
    assert.equal(start.active_question, null);
    assert.equal(start.agent.action, 'quiz_topics');
    assert.match(start.answer, /考点/);
    assert.match(start.answer, /确认/);
    const pending = getPendingQuizTopics(db, unitId);
    assert.ok(pending);
    assert.ok(pending.topics.length >= 3 && pending.topics.length <= 5);
    assert.equal(pending.material_id, 'mat_topics');
    assert.ok(start.pending_quiz_topics?.topics?.length >= 3);

    const refresh = await runTurn(db, {
      unitId,
      userText: '换一批',
      embeddingProvider: fixedProvider(),
    });
    assert.equal(refresh.phase, 'quiz');
    assert.equal(refresh.agent.action, 'quiz_topics');
    assert.match(refresh.answer, /换了一批考点/);
    const pendingAfter = getPendingQuizTopics(db, unitId);
    assert.ok(pendingAfter?.topics?.length >= 3);
    assert.notEqual(pendingAfter.topics[0].id, pending.topics[0].id);

    const cancelled = await runTurn(db, {
      unitId,
      userText: '取消',
      embeddingProvider: fixedProvider(),
    });
    assert.equal(cancelled.phase, 'quiz');
    assert.equal(cancelled.agent.action, 'quiz_topics_cancelled');
    assert.equal(getPendingQuizTopics(db, unitId), null);
    assert.equal(cancelled.pending_quiz_topics, null);

    assert.deepEqual(detectQuizTopicAction('确认出题', { topics: [{ title: 'x' }] }), {
      kind: 'confirm',
    });
    assert.equal(detectQuizTopicAction('确认', null), null);
  } finally {
    db.close();
    restore();
  }
});
