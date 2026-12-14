import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConversation, createUnit, openDb, updatePreferences } from '../db.mjs';
import {
  createUploadedMaterial,
  listMaterials,
  restoreMaterial,
  setMaterialRole,
  softDeleteMaterial,
} from './store.mjs';
import { processNextIngestRun } from './ingest.mjs';
import { createFakeEmbeddingProvider, vectorToBuffer } from './embed.mjs';
import {
  buildCitations,
  searchKnowledge,
  validateCitations,
} from './retrieval.mjs';
import { searchMaterials } from '../tools.mjs';
import { runTurn } from '../agent.mjs';
import { route } from '../mock-llm.mjs';

const MD = `# RAG 与知识库

RAG 先从材料里检索相关片段，再把片段放进上下文，让模型基于片段回答，并给出引用。chunk 太大，噪声多、定位差；chunk 太小，上下文不完整。

## 2.1 切块

工程上按文档结构切分，再在节内递归切分。表格和列表作为原子块，不要从中间切开。长节需要 overlap，避免边界处的语义丢失。

## 2.2 检索链路

检索增强生成先从材料里检索相关片段，再把片段放进上下文，让模型基于片段回答。检索质量取决于 chunk 切分和 embedding。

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
  const dir = await mkdtemp(join(tmpdir(), 'kb-retrieval-'));
  const buffer = Buffer.from(MD, 'utf8');
  const hash = createHash('sha256').update(buffer).digest('hex');
  const storedPath = join(dir, `${hash}.md`);
  await writeFile(storedPath, buffer);
  createUploadedMaterial(db, {
    id: 'mat_retrieval',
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
  const target = db
    .prepare("SELECT id, section_id FROM chunks WHERE text LIKE '%chunk 太大%' ORDER BY id LIMIT 1")
    .get();
  assert.ok(target?.id);
  const chunks = db.prepare('SELECT id FROM chunks').all();
  const targetVector = new Float32Array(1024);
  targetVector[0] = 1;
  const otherVector = new Float32Array(1024);
  otherVector[1] = 1;
  const update = db.prepare('UPDATE chunk_embeddings SET vector = ? WHERE chunk_id = ?');
  for (const chunk of chunks) {
    update.run(vectorToBuffer(chunk.id === target.id ? targetVector : otherVector), chunk.id);
  }
  return { target, chunks };
}

test('dense + FTS + RRF returns current-version hits and section context', async () => {
  const db = openDb(':memory:');
  const { target } = await seedIngested(db);
  const result = await searchKnowledge(db, {
    query: '为什么 chunk 太大会有问题？',
    nodeId: 'context-and-rag',
    provider: fixedProvider(),
  });
  assert.equal(result.coverage, 'full');
  assert.ok(result.warnings.includes('RETRIEVAL_UNCALIBRATED'));
  assert.ok(result.warnings.includes('MAPPING_ABSENT'));
  assert.equal(result.calibrated, false);
  assert.equal(result.hits[0].chunk_id, target.id);
  assert.equal(result.meta.returned_hits, result.hits.length);
  assert.equal(result.meta.requested_top_k, 6);
  assert.ok(result.hits.length >= 2);
  assert.equal(result.hits[0].section_id, target.section_id);
  assert.ok(result.sections.some((section) => section.section_id === target.section_id));
  assert.ok(result.citations.length > 0);
  for (const citation of result.citations) {
    assert.ok(result.hits.some((hit) => hit.chunk_id === citation.chunk_id));
    const hit = result.hits.find((item) => item.chunk_id === citation.chunk_id);
    assert.ok(hit.text.includes(citation.quote));
  }
});

test('coverage handles partial/zero and hides material hits on zero', async () => {
  const db = openDb(':memory:');
  await seedIngested(db);
  const partial = await searchKnowledge(db, {
    query: '为什么 chunk 太大会有问题？',
    provider: fixedProvider(),
    config: { tFull: 2, tPartial: 0.5 },
  });
  assert.equal(partial.coverage, 'partial');
  assert.ok(partial.hits.length > 0);

  const zero = await searchKnowledge(db, {
    query: '为什么 chunk 太大会有问题？',
    provider: fixedProvider(),
    config: { tFull: 2, tPartial: 1.5 },
  });
  assert.equal(zero.coverage, 'zero');
  assert.equal(zero.hits.length, 0);
  assert.equal(zero.citations.length, 0);
  assert.ok(zero.meta.debug_hits.length > 0);
});

test('node mapping scopes retrieval and removes MAPPING_ABSENT', async () => {
  const db = openDb(':memory:');
  const { target } = await seedIngested(db);
  db.prepare(
    `INSERT INTO node_mappings
     (id, node_id, section_id, material_id, heading_snapshot, score, margin, confidence,
      source, status, revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual', 'confirmed', 1, ?, ?)`,
  ).run(
    'map_1',
    'context-and-rag',
    target.section_id,
    'mat_retrieval',
    'RAG 与知识库 / 2.1 切块',
    0.9,
    0.2,
    0.9,
    new Date().toISOString(),
    new Date().toISOString(),
  );
  const result = await searchKnowledge(db, {
    query: '为什么 chunk 太大会有问题？',
    nodeId: 'context-and-rag',
    provider: fixedProvider(),
  });
  assert.equal(result.meta.node_scope, 'context-and-rag');
  assert.ok(!result.warnings.includes('MAPPING_ABSENT'));
  assert.ok(result.hits.every((hit) => hit.section_id === target.section_id));
});

test('citations validate and reject fake chunks/quotes', async () => {
  const db = openDb(':memory:');
  const { target } = await seedIngested(db);
  const result = await searchKnowledge(db, {
    query: '为什么 chunk 太大会有问题？',
    provider: fixedProvider(),
  });
  const valid = validateCitations(result.citations, result.hits);
  assert.equal(valid.invalid.length, 0);
  assert.equal(valid.valid.length, result.citations.length);

  const fake = validateCitations(
    [{ chunk_id: 'chk_missing', quote: '不存在的引用' }],
    result.hits,
  );
  assert.equal(fake.valid.length, 0);
  assert.equal(fake.invalid.length, 1);
  assert.equal(buildCitations([{ ...result.hits[0], text: '' }]).length, 0);
  assert.ok(result.hits.some((hit) => hit.chunk_id === target.id));
});

test('searchMaterials wrapper returns the retrieval result object', async () => {
  const db = openDb(':memory:');
  await seedIngested(db);
  const result = await searchMaterials({
    db,
    query: '为什么 chunk 太大会有问题？',
    nodeId: 'context-and-rag',
    topK: 4,
    provider: fixedProvider(),
  });
  assert.equal(typeof result, 'object');
  assert.ok(Array.isArray(result.hits));
  assert.ok(['full', 'partial', 'zero'].includes(result.coverage));
});

test('deleted and artifact materials leave retrieval, restore brings them back', async () => {
  const db = openDb(':memory:');
  await seedIngested(db);
  assert.equal(listMaterials(db).length, 1);

  softDeleteMaterial(db, 'mat_retrieval');
  assert.equal(listMaterials(db).length, 0);
  const deleted = await searchKnowledge(db, {
    query: '为什么 chunk 太大会有问题？',
    provider: fixedProvider(),
  });
  assert.equal(deleted.coverage, 'zero');
  assert.equal(deleted.hits.length, 0);

  restoreMaterial(db, 'mat_retrieval');
  assert.equal(listMaterials(db).length, 1);
  const restored = await searchKnowledge(db, {
    query: '为什么 chunk 太大会有问题？',
    provider: fixedProvider(),
  });
  assert.ok(restored.hits.length > 0);

  setMaterialRole(db, 'mat_retrieval', 'artifact');
  const artifact = await searchKnowledge(db, {
    query: '为什么 chunk 太大会有问题？',
    provider: fixedProvider(),
  });
  assert.equal(artifact.coverage, 'zero');
  assert.equal(artifact.hits.length, 0);
});

test('reranker reorders candidates and reports metadata', async () => {
  const db = openDb(':memory:');
  await seedIngested(db);
  const reranker = {
    model: 'fake-reranker',
    async rerank(_query, hits) {
      const ordered = [...hits].reverse().map((hit, index) => ({
        ...hit,
        rerank_score: 1 - index / 10,
        score: 1 - index / 10,
      }));
      return {
        hits: ordered,
        meta: {
          enabled: true,
          model: 'fake-reranker',
          top_n: 12,
          candidates_in: hits.length,
          candidates_out: ordered.length,
          latency_ms: 1,
          top_score: ordered[0]?.rerank_score ?? null,
        },
      };
    },
  };
  const result = await searchKnowledge(db, {
    query: '为什么 chunk 太大会有问题？',
    provider: fixedProvider(),
    reranker,
  });
  assert.equal(result.meta.rerank.enabled, true);
  assert.equal(result.meta.rerank.model, 'fake-reranker');
  assert.ok(result.hits.length > 0);
  assert.ok(result.hits.every((hit) => typeof hit.rerank_score === 'number'));
});

test('reranker failure falls back to fused ranking', async () => {
  const db = openDb(':memory:');
  await seedIngested(db);
  const result = await searchKnowledge(db, {
    query: '为什么 chunk 太大会有问题？',
    provider: fixedProvider(),
    reranker: {
      model: 'broken-reranker',
      async rerank() {
        throw new Error('model unavailable');
      },
    },
  });
  assert.ok(result.warnings.includes('RERANK_DEGRADED'));
  assert.equal(result.meta.rerank.degraded, true);
  assert.ok(result.hits.length > 0);
});

test('route marks how/process questions as knowledge questions', () => {
  const processQuestion = route('文件级 RAG 的流程是什么？');
  assert.equal(processQuestion.phase, 'explain');
  assert.equal(processQuestion.needsKnowledge, true);

  const howQuestion = route('Prompt 工程如何防范注入攻击？');
  assert.equal(howQuestion.phase, 'explain');
  assert.equal(howQuestion.needsKnowledge, true);

  const greeting = route('你好');
  assert.equal(greeting.phase, 'chat');
  assert.equal(greeting.needsKnowledge, false);
});

test('route separates general knowledge, material questions, and casual chat', () => {
  const general = route('中国是几几年建立的？');
  assert.equal(general.phase, 'explain');
  assert.equal(general.scope, 'general');
  assert.equal(general.needsKnowledge, true);

  const material = route('什么是 RAG？');
  assert.equal(material.phase, 'explain');
  assert.equal(material.scope, 'material');

  const whyGeneral = route('为什么天空是蓝色的？');
  assert.equal(whyGeneral.scope, 'general');
  const whyMaterial = route('为什么 chunk 太大会有问题？');
  assert.equal(whyMaterial.scope, 'material');
  for (const question of [
    '什么是父子索引？',
    '什么是 Outbox 模式？',
    '什么是幂等性？',
    '怎么做断点恢复？',
    '什么是 TurnPlan？',
  ]) {
    assert.equal(route(question).scope, 'material', question);
  }

  const casual = route('今天好累');
  assert.equal(casual.phase, 'chat');

  const plan = route('帮我制定学习计划');
  assert.equal(plan.phase, 'plan');
});

test('general knowledge question skips retrieval and is labeled', async () => {
  const previousHarness = process.env.HARNESS_MODE;
  const previousLlm = process.env.LLM_MODE;
  delete process.env.HARNESS_MODE;
  delete process.env.LLM_MODE;
  const db = openDb(':memory:');
  try {
    const conversationId = createConversation(db, { title: '通识问答' });
    const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
    const result = await runTurn(db, { unitId, userText: '中国是几几年建立的？' });
    assert.equal(result.phase, 'explain');
    assert.equal(result.scope, 'general');
    assert.match(result.answer, /^通用知识：/);
    assert.equal(result.citations.length, 0);
    assert.ok(!result.trace.steps.some((step) => step.tool === 'search_materials'));
  } finally {
    db.close();
    if (previousHarness === undefined) delete process.env.HARNESS_MODE;
    else process.env.HARNESS_MODE = previousHarness;
    if (previousLlm === undefined) delete process.env.LLM_MODE;
    else process.env.LLM_MODE = previousLlm;
  }
});

test('strict material mode explains the mode instead of using general knowledge', async () => {
  const previousHarness = process.env.HARNESS_MODE;
  delete process.env.HARNESS_MODE;
  const db = openDb(':memory:');
  try {
    updatePreferences(db, { strict_material: true });
    const conversationId = createConversation(db, { title: '严格材料模式' });
    const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
    const result = await runTurn(db, { unitId, userText: '中国是几几年建立的？' });
    assert.equal(result.scope, 'general');
    assert.match(result.answer, /严格材料模式/);
    assert.ok(!result.answer.startsWith('通用知识：'));
  } finally {
    db.close();
    if (previousHarness === undefined) delete process.env.HARNESS_MODE;
    else process.env.HARNESS_MODE = previousHarness;
  }
});

test('agent explain uses SQLite retrieval and never calls search_web', async () => {
  const db = openDb(':memory:');
  const { target } = await seedIngested(db);
  const conversationId = createConversation(db, { title: '检索测试' });
  const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
  const result = await runTurn(db, {
    unitId,
    userText: '为什么 chunk 太大会有问题？',
    embeddingProvider: fixedProvider(),
    retrievalConfig: { tFull: 0.5, tPartial: 0.2 },
  });
  assert.equal(result.phase, 'explain');
  const tools = result.trace.steps.map((step) => step.tool);
  assert.ok(tools.includes('search_materials'));
  assert.ok(!tools.includes('search_web'));
  assert.equal(result.retrieval.coverage, 'full');
  assert.ok(result.citations.length > 0);
  assert.equal(result.citations[0].chunk_id, target.id);
  assert.ok(result.warnings.includes('RETRIEVAL_UNCALIBRATED'));
  assert.ok(result.answer.length > 0);
});

test('agent explain partial answers covered part and keeps citations', async () => {
  const db = openDb(':memory:');
  await seedIngested(db);
  const conversationId = createConversation(db, { title: 'partial测试' });
  const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
  const result = await runTurn(db, {
    unitId,
    userText: '为什么 chunk 太大会有问题？',
    embeddingProvider: fixedProvider(),
    retrievalConfig: { tFull: 2, tPartial: 0.5 },
  });
  assert.equal(result.phase, 'explain');
  assert.equal(result.retrieval.coverage, 'partial');
  assert.ok(result.citations.length > 0);
  assert.match(result.answer, /只覆盖|一部分/);
  assert.match(result.answer, /没有展开/);
  assert.ok(!result.trace.steps.some((step) => step.tool === 'search_web'));
});

test('agent inherits the previous question for follow-up retrieval', async () => {
  const db = openDb(':memory:');
  await seedIngested(db);
  const conversationId = createConversation(db, { title: '追问测试' });
  const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
  await runTurn(db, {
    unitId,
    userText: '为什么 chunk 太大会有问题？',
    embeddingProvider: fixedProvider(),
  });
  const result = await runTurn(db, {
    unitId,
    userText: '为什么？',
    embeddingProvider: fixedProvider(),
  });
  const search = result.trace.steps.find((step) => step.tool === 'search_materials');
  assert.ok(search);
  assert.match(String(search.args.query), /chunk 太大/);
  assert.equal(result.retrieval.coverage, 'full');
});

test('agent explain zero falls back to general knowledge and drops citations', async () => {
  const db = openDb(':memory:');
  await seedIngested(db);
  const conversationId = createConversation(db, { title: 'zero测试' });
  const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
  const result = await runTurn(db, {
    unitId,
    userText: '为什么 chunk 太大会有问题？',
    embeddingProvider: fixedProvider(),
    retrievalConfig: { tFull: 2, tPartial: 1.5 },
  });
  assert.equal(result.phase, 'explain');
  assert.equal(result.retrieval.coverage, 'zero');
  assert.equal(result.citations.length, 0);
  assert.match(result.answer, /^材料里没讲，我用通用知识说：/);
  assert.ok(result.warnings.includes('GENERAL_FALLBACK'));
  assert.ok(!result.trace.steps.some((step) => step.tool === 'search_web'));
});
