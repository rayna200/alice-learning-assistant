import { buildCitations, readSection, searchKnowledge } from '../kb/retrieval.mjs';
import {
  advanceQuizSession,
  createGroundedQuizSession,
  recordQuizAttempt,
  scoreQuizAnswer,
} from '../quiz.mjs';
import { getPlan, recall, remember, updatePlan } from '../tools.mjs';
import { getConversationGoal } from '../db.mjs';

const SEARCH_SCHEMA = {
  type: 'function',
  function: {
    name: 'search_materials',
    description:
      '在当前知识库中按语义、词法、重排查找材料依据。返回 coverage、命中片段、章节与警告。只在需要材料证据时使用；不要用于闲聊、计划、评分或管理操作。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要检索的问题或关键词，使用中文' },
        top_k: { type: 'integer', minimum: 1, maximum: 8, description: '返回片段数，默认 6' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
};

const READ_SCHEMA = {
  type: 'function',
  function: {
    name: 'read_section',
    description:
      '读取一次 search_materials 命中的 section 的完整上下文，用于片段被截断或需要前后文时。只能读取本回合 search hit 指向的 section。',
    parameters: {
      type: 'object',
      properties: {
        section_id: { type: 'string', description: 'search_materials 返回的 section_id' },
      },
      required: ['section_id'],
      additionalProperties: false,
    },
  },
};

function argError(message) {
  return { ok: false, code: 'INVALID_ARGS', message };
}

function optionalString(value, name) {
  if (value === undefined) return null;
  if (typeof value !== 'string') return argError(`${name} must be a string`);
  return null;
}

function validateGenerateQuiz(args) {
  const nodeError = optionalString(args.node_id, 'node_id');
  if (nodeError) return nodeError;
  const materialError = optionalString(args.material_id, 'material_id');
  if (materialError) return materialError;
  if (args.kind !== undefined && !['quick', 'deep'].includes(args.kind)) {
    return argError('kind must be quick or deep');
  }
  let topics = [];
  if (args.topics !== undefined) {
    if (!Array.isArray(args.topics) || args.topics.length < 3 || args.topics.length > 5) {
      return argError('topics must be an array of 3-5 strings');
    }
    topics = args.topics.map((topic) => (typeof topic === 'string' ? topic.trim() : ''));
    if (topics.some((topic) => topic.length === 0 || topic.length > 200)) {
      return argError('topics must be non-empty strings up to 200 chars');
    }
  }
  return {
    ok: true,
    args: {
      node_id: args.node_id ?? null,
      material_id: args.material_id ?? null,
      kind: args.kind ?? 'deep',
      topics,
    },
  };
}

function validateScoreQuizAnswer(args) {
  if (typeof args.question_id !== 'string' || args.question_id.trim().length === 0) {
    return argError('question_id must be a non-empty string');
  }
  if (typeof args.answer !== 'string') return argError('answer must be a string');
  return { ok: true, args: { question_id: args.question_id.trim(), answer: args.answer } };
}

function validateRecordQuizAttempt(args) {
  if (typeof args.question_id !== 'string' || args.question_id.trim().length === 0) {
    return argError('question_id must be a non-empty string');
  }
  if (typeof args.user_answer !== 'string') return argError('user_answer must be a string');
  if (typeof args.score !== 'number' || args.score < 0 || args.score > 5) {
    return argError('score must be a number from 0 to 5');
  }
  if (!['full', 'half', 'off_topic', 'skipped'].includes(args.band)) {
    return argError('band must be full/half/off_topic/skipped');
  }
  if (args.missing_points !== undefined && !Array.isArray(args.missing_points)) {
    return argError('missing_points must be an array');
  }
  if (typeof args.feedback !== 'string') return argError('feedback must be a string');
  return {
    ok: true,
    args: {
      question_id: args.question_id.trim(),
      user_answer: args.user_answer,
      score: args.score,
      band: args.band,
      missing_points: args.missing_points ?? [],
      feedback: args.feedback,
      model: args.model ?? null,
      latency_ms: args.latency_ms ?? null,
    },
  };
}

function validateAdvanceQuestion(args) {
  if (typeof args.session_id !== 'string' || args.session_id.trim().length === 0) {
    return argError('session_id must be a non-empty string');
  }
  if (!Number.isInteger(args.next_index) || args.next_index < 0) {
    return argError('next_index must be a non-negative integer');
  }
  return { ok: true, args: { session_id: args.session_id.trim(), next_index: args.next_index } };
}

function validateRecallMemory(args) {
  const scope = args.scope ?? 'unit';
  if (!['unit', 'conversation', 'profile'].includes(scope)) {
    return argError('scope must be unit/conversation/profile');
  }
  return { ok: true, args: { scope } };
}

function validateRemember(args) {
  if (typeof args.note !== 'string' || args.note.trim().length === 0) {
    return argError('note must be a non-empty string');
  }
  if (args.note.length > 1000) return argError('note is too long (max 1000 chars)');
  if (args.weak_points !== undefined && !Array.isArray(args.weak_points)) {
    return argError('weak_points must be an array');
  }
  return {
    ok: true,
    args: { note: args.note.trim(), weak_points: args.weak_points ?? [] },
  };
}

function validateGetPlan(args) {
  const range = args.range ?? 'today';
  if (!['today', 'week'].includes(range)) return argError('range must be today/week');
  return { ok: true, args: { range } };
}

function validateProposePlanChange(args) {
  if (!args.change || typeof args.change !== 'object' || Array.isArray(args.change)) {
    return argError('change must be an object');
  }
  return { ok: true, args: { change: args.change } };
}

const PROGRAM_TOOLS = [
  {
    name: 'generate_quiz',
    domain: 'assessment',
    timeoutMs: 60000,
    validate: validateGenerateQuiz,
    handler: ({ args, context }) =>
      createGroundedQuizSession(context.db, {
        unit: context.unit,
        nodeId: args.node_id ?? context.unit.node_id,
        profile: context.ctx?.profile ?? {},
        materialId: args.material_id,
        kind: args.kind ?? 'deep',
        goal: context.ctx?.goal ?? null,
        topics: args.topics ?? [],
      }),
  },
  {
    name: 'score_quiz_answer',
    domain: 'assessment',
    timeoutMs: 8000,
    validate: validateScoreQuizAnswer,
    handler: ({ args, context }) =>
      scoreQuizAnswer(context.db, { questionId: args.question_id, answer: args.answer }),
  },
  {
    name: 'record_quiz_attempt',
    domain: 'progress',
    timeoutMs: 1000,
    validate: validateRecordQuizAttempt,
    handler: ({ args, context }) =>
      recordQuizAttempt(context.db, {
        questionId: args.question_id,
        userAnswer: args.user_answer,
        draft: {
          score: args.score,
          band: args.band,
          missingPoints: args.missing_points,
          feedback: args.feedback,
          model: args.model,
          latencyMs: args.latency_ms,
        },
      }),
  },
  {
    name: 'advance_question',
    domain: 'progress',
    timeoutMs: 1000,
    validate: validateAdvanceQuestion,
    handler: ({ args, context }) =>
      advanceQuizSession(context.db, args.session_id, args.next_index),
  },
  {
    name: 'recall_memory',
    domain: 'memory',
    timeoutMs: 1000,
    validate: validateRecallMemory,
    handler: ({ args, context }) =>
      recall({
        db: context.db,
        unit: context.unit,
        conversation: context.conversation,
        scope: args.scope,
      }),
  },
  {
    name: 'remember',
    domain: 'memory',
    timeoutMs: 1000,
    validate: validateRemember,
    handler: ({ args, context }) =>
      remember({
        db: context.db,
        unit: context.unit,
        conversation: context.conversation,
        note: args.note,
        weakPoints: args.weak_points,
      }),
  },
  {
    name: 'get_plan',
    domain: 'plan',
    timeoutMs: 1000,
    validate: validateGetPlan,
    handler: ({ args, context }) => {
      let goalId;
      if (context.ctx?.goal) {
        goalId = context.ctx.goal.goal_id ?? null;
      } else if (context.conversation?.id) {
        goalId = getConversationGoal(context.db, context.conversation.id)?.goal_id ?? null;
      }
      return getPlan({ db: context.db, range: args.range, goalId });
    },
  },
  {
    name: 'propose_plan_change',
    domain: 'plan',
    timeoutMs: 1000,
    validate: validateProposePlanChange,
    handler: ({ args, context }) =>
      updatePlan({ db: context.db, unit: context.unit, change: args.change }),
  },
];

const REGISTRY = new Map([
  ['search_materials', { schema: SEARCH_SCHEMA, domain: 'retrieval', modelVisible: true }],
  ['read_section', { schema: READ_SCHEMA, domain: 'retrieval', modelVisible: true }],
  ...PROGRAM_TOOLS.map((tool) => [
    tool.name,
    {
      domain: tool.domain,
      modelVisible: false,
      timeoutMs: tool.timeoutMs,
      validate: tool.validate,
      handler: tool.handler,
    },
  ]),
]);

export function modelTools(allowedTools = []) {
  return allowedTools
    .map((name) => {
      const entry = REGISTRY.get(name);
      return entry?.modelVisible ? entry.schema : null;
    })
    .filter(Boolean);
}

export function toolCallKey(name, args) {
  if (name === 'search_materials') {
    return `${name}:${String(args?.query ?? '').trim().toLowerCase().replace(/\s+/gu, ' ')}`;
  }
  return `${name}:${String(args?.section_id ?? '').trim()}`;
}

export function validateToolCall({ name, args, context }) {
  const entry = REGISTRY.get(name);
  if (!entry) {
    return { ok: false, code: 'TOOL_NOT_ALLOWED', message: `tool not allowed: ${name}` };
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, code: 'INVALID_ARGS', message: 'arguments must be a JSON object' };
  }
  if (!entry.modelVisible) {
    if (!context.programInvocation) {
      return { ok: false, code: 'TOOL_NOT_ALLOWED', message: `tool is program-bound: ${name}` };
    }
    return entry.validate(args);
  }
  if (!context.allowedTools.includes(name)) {
    return { ok: false, code: 'TOOL_NOT_ALLOWED', message: `tool not available in this step: ${name}` };
  }

  if (name === 'search_materials') {
    const extra = Object.keys(args).filter((key) => key !== 'query' && key !== 'top_k');
    if (extra.length > 0) {
      return { ok: false, code: 'INVALID_ARGS', message: `unexpected arguments: ${extra.join(', ')}` };
    }
    if (typeof args.query !== 'string' || args.query.trim().length === 0) {
      return { ok: false, code: 'INVALID_ARGS', message: 'query must be a non-empty string' };
    }
    if (args.query.length > 500) {
      return { ok: false, code: 'INVALID_ARGS', message: 'query is too long (max 500 chars)' };
    }
    if (args.top_k !== undefined) {
      const topK = Number(args.top_k);
      if (!Number.isInteger(topK) || topK < 1 || topK > 8) {
        return { ok: false, code: 'INVALID_ARGS', message: 'top_k must be an integer from 1 to 8' };
      }
    }
    return { ok: true, name, args: { query: args.query.trim(), top_k: args.top_k } };
  }

  const extra = Object.keys(args).filter((key) => key !== 'section_id');
  if (extra.length > 0) {
    return { ok: false, code: 'INVALID_ARGS', message: `unexpected arguments: ${extra.join(', ')}` };
  }
  if (typeof args.section_id !== 'string' || args.section_id.trim().length === 0) {
    return { ok: false, code: 'INVALID_ARGS', message: 'section_id must be a non-empty string' };
  }
  const sectionId = args.section_id.trim();
  if (!context.seenSectionIds.has(sectionId)) {
    return {
      ok: false,
      code: 'READ_SECTION_NOT_IN_CONTEXT',
      message: 'only a section returned by this turn search_materials can be read',
    };
  }
  return { ok: true, name, args: { section_id: sectionId } };
}

function truncate(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function round(value) {
  return typeof value === 'number' ? Math.round(value * 1000) / 1000 : value;
}

export function compactSearchResult(result, { maxText = 1200 } = {}) {
  return {
    ok: true,
    tool: 'search_materials',
    coverage: result.coverage,
    warnings: result.warnings ?? [],
    hits: (result.hits ?? []).map((hit) => ({
      chunk_id: hit.chunk_id,
      material_id: hit.material_id,
      material_title: hit.material_title,
      chapter: hit.chapter,
      section: hit.section,
      section_id: hit.section_id,
      heading_path: hit.heading_path,
      page: hit.page ?? null,
      text: truncate(hit.text, maxText),
      score: round(hit.score),
      dense_score: round(hit.dense_score),
      rerank_score: round(hit.rerank_score),
    })),
    sections: (result.sections ?? []).map((section) => ({
      section_id: section.section_id,
      title: section.title,
      heading_path: section.heading_path,
      token_count: section.token_count,
      context_truncated: Boolean(section.context_truncated),
    })),
    meta: {
      elapsed_ms: result.meta?.elapsed_ms ?? null,
      top_dense_score: round(result.meta?.top_dense_score),
      term_coverage: round(result.meta?.term_coverage),
      thresholds: result.meta?.thresholds ?? null,
      rerank: result.meta?.rerank
        ? {
            enabled: Boolean(result.meta.rerank.enabled),
            degraded: Boolean(result.meta.rerank.degraded),
            top_score: round(result.meta.rerank.top_score),
            latency_ms: result.meta.rerank.latency_ms ?? null,
          }
        : null,
      candidates: result.meta?.candidates ?? null,
    },
  };
}

export function compactReadResult(section, { maxChars = 4000 } = {}) {
  return {
    ok: true,
    tool: 'read_section',
    section_id: section.section_id,
    material_id: section.material_id,
    material_title: section.material_title,
    chapter: section.chapter,
    section: section.section,
    heading_path: section.heading_path,
    page: section.page ?? null,
    truncated: Boolean(section.truncated),
    text: truncate(section.text, maxChars),
    chunks: section.chunks.map((chunk) => ({
      chunk_id: chunk.chunk_id,
      text: truncate(chunk.text, 1600),
      page: chunk.page ?? null,
    })),
  };
}

export function updateContextFromSearch(context, result) {
  const rank = { zero: 0, partial: 1, full: 2 };
  const coverage = result.coverage ?? 'zero';
  context.lastSearch = result;
  if (rank[coverage] >= rank[context.coverage ?? 'zero']) {
    context.bestSearch = result;
    context.coverage = coverage;
    context.hits = result.hits ?? [];
  }
  for (const hit of result.hits ?? []) {
    if (hit.chunk_id) context.allowedChunks.set(hit.chunk_id, hit);
    if (hit.section_id) context.seenSectionIds.add(hit.section_id);
  }
  for (const section of result.sections ?? []) {
    if (section.section_id) context.seenSectionIds.add(section.section_id);
  }
}

export function updateContextFromRead(context, section) {
  context.seenSectionIds.add(section.section_id);
  for (const chunk of section.chunks ?? []) {
    context.allowedChunks.set(chunk.chunk_id, {
      chunk_id: chunk.chunk_id,
      section_id: section.section_id,
      material_id: section.material_id,
      material_title: section.material_title,
      chapter: section.chapter,
      section: section.section,
      heading_path: section.heading_path,
      page: chunk.page ?? section.page ?? null,
      text: chunk.text,
      char_start: chunk.char_start,
      char_end: chunk.char_end,
      document_version_id: section.document_version_id ?? null,
    });
  }
}

export async function executeSearch({
  db,
  query,
  topK,
  provider,
  retrievalConfig,
  reranker,
  nodeId,
}) {
  return searchKnowledge(db, {
    query,
    nodeId,
    topK,
    provider,
    config: retrievalConfig,
    reranker,
  });
}

export function executeRead(db, sectionId, { maxChars = 4000 } = {}) {
  return readSection(db, sectionId, { maxChars });
}

function withTimeout(factory, ms, code) {
  let timer;
  return Promise.race([
    Promise.resolve().then(factory),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(code);
        error.code = code;
        reject(error);
      }, ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function executeTool({ name, args, context }) {
  const entry = REGISTRY.get(name);
  if (!entry) {
    return toolErrorMessage('TOOL_NOT_ALLOWED', `tool not allowed: ${name}`);
  }
  const validation = validateToolCall({ name, args, context });
  if (!validation.ok) return validation;

  if (name === 'search_materials') {
    const raw = await executeSearch({
      db: context.db,
      query: validation.args.query,
      topK: validation.args.top_k ?? context.config?.searchTopK ?? 6,
      provider: context.embeddingProvider,
      retrievalConfig: context.retrievalConfig,
      reranker: context.reranker,
      nodeId: context.nodeId,
    });
    updateContextFromSearch(context, raw);
    return { ok: true, result: raw };
  }

  if (name === 'read_section') {
    const section = executeRead(context.db, validation.args.section_id, {
      maxChars: context.config?.readMaxChars ?? 4000,
    });
    if (!section) {
      return toolErrorMessage('SECTION_NOT_FOUND', 'section is not readable in the current index');
    }
    updateContextFromRead(context, section);
    return { ok: true, result: section };
  }

  return {
    ok: true,
    result: await withTimeout(
      () => entry.handler({ args: validation.args, context }),
      entry.timeoutMs ?? 10000,
      'TOOL_TIMEOUT',
    ),
  };
}

export function citationsForUsedIds(context, usedIds) {
  const hits = [];
  for (const id of usedIds ?? []) {
    const hit = context.allowedChunks.get(id);
    if (hit) hits.push(hit);
  }
  return buildCitations(hits, { max: 3 });
}

export function fallbackCitations(context) {
  const hits = ((context.bestSearch ?? context.lastSearch)?.hits ?? []).slice(0, 3);
  return hits.length > 0 ? buildCitations(hits, { max: 3 }) : [];
}

export function toolErrorMessage(code, message, hint = null) {
  return {
    ok: false,
    code,
    message,
    ...(hint ? { hint } : {}),
  };
}

export function isToolAllowed(name, context) {
  return Boolean(REGISTRY.get(name)?.modelVisible) && context.allowedTools.includes(name);
}
