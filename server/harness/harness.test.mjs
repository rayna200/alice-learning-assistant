import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConversation,
  createQuizSession,
  createTurn,
  createUnit,
  getUnitContext,
  openDb,
} from '../db.mjs';
import { createUploadedMaterial } from '../kb/store.mjs';
import { processNextIngestRun } from '../kb/ingest.mjs';
import { createFakeEmbeddingProvider } from '../kb/embed.mjs';
import { readSection } from '../kb/retrieval.mjs';
import { getHarnessConfig } from './config.mjs';
import { buildWorkcard } from './workcard.mjs';
import { runHarnessTurn } from './loop.mjs';
import { STRICT_MATERIAL_MESSAGE } from '../general.mjs';
import { executeTool, toolCallKey, updateContextFromSearch, validateToolCall } from './tools.mjs';

const MATERIAL_MD = `# RAG 与知识库

RAG 先从材料里检索相关片段，再把片段放进上下文，让模型基于片段回答，并给出引用。

## 2.1 检索

检索质量取决于 chunk 切分和 embedding。chunk 太大，噪声多；chunk 太小，上下文不完整。
`;

async function createHarnessFixture() {
  const db = openDb(':memory:');
  const dir = await mkdtemp(join(tmpdir(), 'harness-loop-'));
  const buffer = Buffer.from(MATERIAL_MD);
  const hash = createHash('sha256').update(buffer).digest('hex');
  const storedPath = join(dir, `${hash}.md`);
  await writeFile(storedPath, buffer);
  createUploadedMaterial(db, {
    id: 'mat_harness',
    title: 'RAG 与知识库',
    filename: 'rag.md',
    format: 'md',
    sizeBytes: buffer.length,
    textChars: MATERIAL_MD.length,
    contentHash: hash,
    storedPath,
  });
  const provider = createFakeEmbeddingProvider({ dim: 1024 });
  const ingest = await processNextIngestRun(db, provider);
  assert.equal(ingest.ok, true);

  const conversationId = createConversation(db, { title: 'harness' });
  const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
  const ctx = getUnitContext(db, unitId);
  const turnId = createTurn(db, { unitId, mode: 'text' });
  return { db, provider, unitId, turnId, ctx };
}

function finalFromToolMessages(messages) {
  const toolMessage = [...messages].reverse().find((message) => message.role === 'tool');
  if (!toolMessage) {
    return {
      role: 'assistant',
      content: JSON.stringify({
        answer: '材料里没讲。',
        used_chunk_ids: [],
        coverage_ack: 'zero',
        refused: false,
      }),
    };
  }
  const toolResult = JSON.parse(toolMessage.content);
  const hit = toolResult.hits?.[0];
  return {
    role: 'assistant',
    content: JSON.stringify({
      answer: hit ? 'RAG 先检索片段，再基于片段回答。' : '材料里没讲。',
      used_chunk_ids: hit ? [hit.chunk_id] : [],
      coverage_ack: toolResult.coverage ?? 'zero',
      refused: false,
    }),
  };
}

test('program-bound tools require program invocation and share the registry', async () => {
  const { db, turnId, ctx } = await createHarnessFixture();
  const denied = validateToolCall({
    name: 'get_plan',
    args: { range: 'today' },
    context: { allowedTools: ['search_materials'] },
  });
  assert.equal(denied.code, 'TOOL_NOT_ALLOWED');

  const context = {
    programInvocation: true,
    db,
    unit: ctx.unit,
    conversation: ctx.conversation,
    ctx,
  };
  const plan = await executeTool({ name: 'get_plan', args: { range: 'today' }, context });
  assert.equal(plan.ok, true);
  assert.ok(Array.isArray(plan.result));

  const remembered = await executeTool({
    name: 'remember',
    args: { note: 'registry smoke', weak_points: ['RAG'] },
    context,
  });
  assert.equal(remembered.ok, true);
  assert.ok(remembered.result.memory_id);

  const proposed = await executeTool({
    name: 'propose_plan_change',
    args: { change: { action: 'add', activity: '复习 RAG', target_minutes: 10 } },
    context,
  });
  assert.equal(proposed.ok, true);
  assert.equal(proposed.result.status, 'pending_confirmation');

  const session = createQuizSession(db, {
    unitId: ctx.unit.id,
    nodeId: 'context-and-rag',
    questions: [
      {
        id: 'qq_registry',
        ordinal: 0,
        type: 'concept',
        public: { id: 'qq_registry', question: '什么是 RAG？' },
        internal: { answer_key: ['检索增强生成'] },
        sourceChunkIds: ['chk_missing'],
      },
    ],
  });
  const recorded = await executeTool({
    name: 'record_quiz_attempt',
    args: {
      question_id: 'qq_registry',
      user_answer: '跳过',
      score: 0,
      band: 'skipped',
      missing_points: [],
      feedback: '先跳过',
    },
    context,
  });
  assert.equal(recorded.ok, true);
  assert.equal(recorded.result.attempt.band, 'skipped');
  const duplicate = await executeTool({
    name: 'record_quiz_attempt',
    args: {
      question_id: 'qq_registry',
      user_answer: '跳过',
      score: 0,
      band: 'skipped',
      missing_points: [],
      feedback: '先跳过',
    },
    context,
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.result.already_scored, true);
  assert.ok(session.id);
  db.close();
});

test('chat step accepts plain text without JSON repair', async () => {
  const { db, provider, turnId, ctx } = await createHarnessFixture();
  const config = {
    ...getHarnessConfig({ MIMO_API_KEY: 'test', HARNESS_MODE: 'on' }),
    maxToolCalls: 3,
    maxModelRounds: 3,
    turnDeadlineMs: 5000,
  };
  const chatFn = async () => ({
    message: { role: 'assistant', content: '你好呀，今天想聊点什么？' },
    usage: null,
    model: 'fake',
    latency_ms: 1,
  });
  const trace = { phase: 'chat', preface: '', steps: [], events: [], elapsed_ms: 0 };
  const result = await runHarnessTurn({
    db,
    turnId,
    unit: ctx.unit,
    conversation: ctx.conversation,
    ctx,
    userText: '你好，先聊两句',
    phase: 'chat',
    routed: { phase: 'chat', needsKnowledge: false, startAssessment: false },
    sessionMode: 'explain',
    embeddingProvider: provider,
    retrievalConfig: null,
    reranker: null,
    trace,
    config,
    chatFn,
  });
  assert.equal(result.answer, '你好呀，今天想聊点什么？');
  assert.equal(result.citations.length, 0);
  assert.equal(result.harness.step_kind, 'chat');
  assert.equal(result.harness.rounds, 1);
  assert.equal(result.harness.finalization_calls, 0);
  db.close();
});

test('workcard injects plan, memory and quiz progress as read-only context', () => {
  const card = buildWorkcard({
    unit: {
      id: 'u_1',
      node_id: 'context-and-rag',
      teaching_mode: 'explain',
      target_minutes: 20,
      score_summary_json: JSON.stringify({ last_score: 4 }),
    },
    phase: 'explain',
    routed: { phase: 'explain', needsKnowledge: true, reason: 'test' },
    userText: '什么是 RAG？',
    stepKind: 'teach',
    config: getHarnessConfig({ HARNESS_MODE: 'on', MIMO_API_KEY: 'test' }),
    ctx: {
      plan: [{ date: '2026-12-11', activity: '复习 RAG', target_minutes: 20, status: 'planned' }],
      memory: {
        unit: { summary: '上次卡在 chunk', weak_points: ['chunk 切分'] },
        conversation: { summary: '会话摘要', weak_points: [] },
        profile: { summary: '学习档案', weak_points: [] },
      },
    },
  });
  assert.equal(card.context_snapshot.plan.length, 1);
  assert.match(card.context_snapshot.memory.unit, /chunk/);
  assert.deepEqual(card.context_snapshot.memory.weak_points, ['chunk 切分']);
  assert.equal(card.context_snapshot.quiz.score_summary.last_score, 4);
  assert.deepEqual(card.allowed_tools, ['search_materials', 'read_section']);
});

test('a later zero search does not erase an earlier full result', () => {
  const context = {
    allowedTools: ['search_materials'],
    seenSectionIds: new Set(),
    allowedChunks: new Map(),
    previousCalls: new Map(),
    coverage: 'zero',
    hits: [],
  };
  updateContextFromSearch(context, {
    coverage: 'full',
    hits: [{ chunk_id: 'chk_full', section_id: 'sec_full', text: 'RAG' }],
    sections: [],
  });
  updateContextFromSearch(context, {
    coverage: 'zero',
    hits: [],
    sections: [],
  });
  assert.equal(context.coverage, 'full');
  assert.equal(context.hits.length, 1);
  assert.equal(context.bestSearch.coverage, 'full');
  assert.equal(context.lastSearch.coverage, 'zero');
});

test('read_section returns current section text and chunks', async () => {
  const { db } = await createHarnessFixture();
  const section = db
    .prepare(
      `SELECT s.id FROM sections s
       JOIN chapters ch ON ch.id = s.chapter_id
       WHERE ch.material_id = 'mat_harness' ORDER BY s.ordinal ASC LIMIT 1`,
    )
    .get();
  const result = readSection(db, section.id);
  assert.ok(result);
  assert.equal(result.material_id, 'mat_harness');
  assert.match(result.text, /RAG/);
  assert.ok(result.chunks.length > 0);
  assert.equal(readSection(db, 'sec_missing'), null);
  db.close();
});

test('tool validation rejects bad args and sections outside search context', () => {
  const context = {
    allowedTools: ['search_materials', 'read_section'],
    seenSectionIds: new Set(['sec_ok']),
    allowedChunks: new Map(),
  };
  assert.equal(
    validateToolCall({ name: 'search_materials', args: { query: '  ' }, context }).code,
    'INVALID_ARGS',
  );
  assert.equal(
    validateToolCall({ name: 'search_materials', args: { query: 'RAG', top_k: 99 }, context }).code,
    'INVALID_ARGS',
  );
  assert.equal(
    validateToolCall({ name: 'read_section', args: { section_id: 'sec_other' }, context }).code,
    'READ_SECTION_NOT_IN_CONTEXT',
  );
  const read = validateToolCall({ name: 'read_section', args: { section_id: 'sec_ok' }, context });
  assert.equal(read.ok, true);
  assert.equal(
    toolCallKey('search_materials', { query: ' RAG  检索 ', top_k: 6 }),
    toolCallKey('search_materials', { query: 'rag 检索', top_k: 8 }),
  );
});

test('program-first harness retrieves once, calls model once and builds citations', async () => {
  const { db, provider, turnId, ctx } = await createHarnessFixture();
  const config = {
    ...getHarnessConfig({ MIMO_API_KEY: 'test', HARNESS_MODE: 'on' }),
    maxToolCalls: 3,
    maxModelRounds: 3,
    turnDeadlineMs: 10000,
    searchTimeoutMs: 5000,
    readTimeoutMs: 2000,
  };
  let calls = 0;
  const chatFn = async ({ tools }) => {
    calls += 1;
    assert.equal(tools, null);
    return {
      message: {
        role: 'assistant',
        content: JSON.stringify({
          answer: 'RAG 先检索片段，再基于片段回答。',
          used_hit_indexes: [1],
          coverage_ack: 'full',
          refused: false,
        }),
      },
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      model: 'fake',
      latency_ms: 1,
    };
  };
  const trace = { phase: 'explain', preface: '', steps: [], events: [], elapsed_ms: 0 };
  const result = await runHarnessTurn({
    db,
    turnId,
    unit: ctx.unit,
    conversation: ctx.conversation,
    ctx,
    userText: 'RAG 怎么检索？',
    phase: 'explain',
    routed: { phase: 'explain', needsKnowledge: true, reason: 'test' },
    sessionMode: 'explain',
    embeddingProvider: provider,
    retrievalConfig: {
      tFull: 0,
      tPartial: 0,
      minTermCoverage: 0,
      minZeroTermCoverage: 0,
    },
    reranker: null,
    trace,
    config,
    chatFn,
  });

  assert.equal(calls, 1);
  assert.equal(result.harness.tool_calls, 1);
  assert.equal(result.harness.rounds, 1);
  assert.ok(result.citations.length > 0);
  assert.match(result.answer, /RAG/);
  assert.equal(trace.steps[0].tool, 'search_materials');
  assert.equal(trace.steps[0].status, 'ok');
  db.close();
});

test('program-first harness falls back when model JSON is invalid', async () => {
  const { db, provider, turnId, ctx } = await createHarnessFixture();
  const config = {
    ...getHarnessConfig({ MIMO_API_KEY: 'test', HARNESS_MODE: 'on' }),
    maxToolCalls: 2,
    maxModelRounds: 3,
    turnDeadlineMs: 10000,
    searchTimeoutMs: 5000,
    readTimeoutMs: 2000,
  };
  let calls = 0;
  const chatFn = async () => {
    calls += 1;
    return {
      message: { role: 'assistant', content: '这不是 JSON' },
      usage: null,
      model: 'fake',
      latency_ms: 1,
    };
  };
  const trace = { phase: 'explain', preface: '', steps: [], events: [], elapsed_ms: 0 };
  const result = await runHarnessTurn({
    db,
    turnId,
    unit: ctx.unit,
    conversation: ctx.conversation,
    ctx,
    userText: 'RAG 怎么检索？',
    phase: 'explain',
    routed: { phase: 'explain', needsKnowledge: true, reason: 'test' },
    sessionMode: 'explain',
    embeddingProvider: provider,
    retrievalConfig: {
      tFull: 0,
      tPartial: 0,
      minTermCoverage: 0,
      minZeroTermCoverage: 0,
    },
    reranker: null,
    trace,
    config,
    chatFn,
  });

  assert.equal(calls, 2);
  assert.equal(result.harness.tool_calls, 1);
  assert.ok(result.answer.length > 0);
  assert.ok(result.warnings.includes('HARNESS_JSON_REPAIR_FAILED'));
  assert.ok(result.citations.length > 0);
  db.close();
});

test('harness turns tool timeout into a model-visible error and fails closed', async () => {
  const { db, provider, turnId, ctx } = await createHarnessFixture();
  const hangingProvider = {
    ...provider,
    async embedOne() {
      return new Promise(() => {});
    },
  };
  const config = {
    ...getHarnessConfig({ MIMO_API_KEY: 'test', HARNESS_MODE: 'on' }),
    maxToolCalls: 2,
    maxModelRounds: 2,
    turnDeadlineMs: 5000,
    searchTimeoutMs: 5,
    readTimeoutMs: 5,
  };
  let calls = 0;
  const chatFn = async ({ messages, forceFinal }) => {
    calls += 1;
    if (forceFinal || calls > 1) {
      return { message: finalFromToolMessages(messages), usage: null, model: 'fake', latency_ms: 1 };
    }
    return {
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_timeout',
            type: 'function',
            function: { name: 'search_materials', arguments: JSON.stringify({ query: 'RAG 检索' }) },
          },
        ],
      },
      usage: null,
      model: 'fake',
      latency_ms: 1,
    };
  };
  const trace = { phase: 'explain', preface: '', steps: [], events: [], elapsed_ms: 0 };
  const result = await runHarnessTurn({
    db,
    turnId,
    unit: ctx.unit,
    conversation: ctx.conversation,
    ctx,
    userText: 'RAG 怎么检索？',
    phase: 'explain',
    routed: { phase: 'explain', needsKnowledge: true, reason: 'test' },
    sessionMode: 'explain',
    embeddingProvider: hangingProvider,
    retrievalConfig: { tFull: 0, tPartial: 0, minTermCoverage: 0, minZeroTermCoverage: 0 },
    reranker: null,
    trace,
    config,
    chatFn,
  });

  assert.equal(trace.steps[0].tool, 'search_materials');
  assert.equal(trace.steps[0].status, 'timeout');
  assert.ok(result.warnings.includes('NO_RETRIEVAL'));
  assert.match(result.answer, /^材料里没讲，我用通用知识说：/);
  db.close();
});

test('strict material mode explains the mode instead of using general fallback', async () => {
  const { db, provider, turnId, ctx } = await createHarnessFixture();
  const hangingProvider = {
    ...provider,
    async embedOne() {
      return new Promise(() => {});
    },
  };
  const config = {
    ...getHarnessConfig({ MIMO_API_KEY: 'test', HARNESS_MODE: 'on' }),
    maxToolCalls: 2,
    maxModelRounds: 2,
    turnDeadlineMs: 5000,
    searchTimeoutMs: 5,
    readTimeoutMs: 5,
  };
  let calls = 0;
  let generalCalls = 0;
  const chatFn = async ({ messages, forceFinal }) => {
    calls += 1;
    if (String(messages?.[0]?.content ?? '').includes('一般知识问答')) generalCalls += 1;
    if (forceFinal || calls > 1) {
      return { message: finalFromToolMessages(messages), usage: null, model: 'fake', latency_ms: 1 };
    }
    return {
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_strict',
            type: 'function',
            function: { name: 'search_materials', arguments: JSON.stringify({ query: 'RAG 检索' }) },
          },
        ],
      },
      usage: null,
      model: 'fake',
      latency_ms: 1,
    };
  };
  const trace = { phase: 'explain', preface: '', steps: [], events: [], elapsed_ms: 0 };
  const result = await runHarnessTurn({
    db,
    turnId,
    unit: ctx.unit,
    conversation: ctx.conversation,
    ctx,
    userText: 'RAG 怎么检索？',
    phase: 'explain',
    routed: { phase: 'explain', needsKnowledge: true, reason: 'test', scope: 'material' },
    sessionMode: 'explain',
    embeddingProvider: hangingProvider,
    retrievalConfig: { tFull: 0, tPartial: 0, minTermCoverage: 0, minZeroTermCoverage: 0 },
    reranker: null,
    trace,
    config,
    chatFn,
    strictMaterial: true,
  });

  assert.equal(result.answer, STRICT_MATERIAL_MESSAGE);
  assert.ok(result.warnings.includes('STRICT_MATERIAL'));
  assert.equal(generalCalls, 0);
  db.close();
});

test('partial retrieval with model ack zero falls back to general knowledge', async () => {
  const { db, provider, turnId, ctx } = await createHarnessFixture();
  const config = {
    ...getHarnessConfig({ MIMO_API_KEY: 'test', HARNESS_MODE: 'on' }),
    maxToolCalls: 3,
    maxModelRounds: 3,
    turnDeadlineMs: 10000,
    searchTimeoutMs: 5000,
    readTimeoutMs: 2000,
  };
  const chatFn = async ({ messages }) => {
    if (String(messages?.[0]?.content ?? '').includes('一般知识问答')) {
      return {
        message: { role: 'assistant', content: 'RAG 先检索材料片段，再基于片段回答。' },
        usage: null,
        model: 'fake',
        latency_ms: 1,
      };
    }
    return {
      message: {
        role: 'assistant',
        content: JSON.stringify({
          answer: '材料里没有讲。',
          used_hit_indexes: [1],
          coverage_ack: 'zero',
          refused: false,
        }),
      },
      usage: null,
      model: 'fake',
      latency_ms: 1,
    };
  };
  const trace = { phase: 'explain', preface: '', steps: [], events: [], elapsed_ms: 0 };
  const result = await runHarnessTurn({
    db,
    turnId,
    unit: ctx.unit,
    conversation: ctx.conversation,
    ctx,
    userText: 'RAG 怎么检索？',
    phase: 'explain',
    routed: { phase: 'explain', needsKnowledge: true, reason: 'test', scope: 'material' },
    sessionMode: 'explain',
    embeddingProvider: provider,
    retrievalConfig: {
      tFull: 2,
      tPartial: 0.0001,
      minTermCoverage: 0,
      minZeroTermCoverage: 0,
    },
    reranker: null,
    trace,
    config,
    chatFn,
  });

  assert.equal(result.harness.retrieval_sufficiency, 'partial');
  assert.match(result.answer, /^材料里没讲，我用通用知识说：/);
  assert.match(result.answer, /检索/);
  assert.ok(result.warnings.includes('GENERAL_FALLBACK'));
  assert.equal(result.citations.length, 0);
  db.close();
});
