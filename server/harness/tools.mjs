import { buildCitations, readSection, searchKnowledge } from '../kb/retrieval.mjs';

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

const REGISTRY = new Map([
  ['search_materials', { schema: SEARCH_SCHEMA, domain: 'retrieval', modelVisible: true }],
  ['read_section', { schema: READ_SCHEMA, domain: 'retrieval', modelVisible: true }],
]);

export function modelTools(allowedTools = []) {
  return allowedTools
    .map((name) => REGISTRY.get(name)?.schema)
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
  if (!entry || !entry.modelVisible) {
    return { ok: false, code: 'TOOL_NOT_ALLOWED', message: `tool not allowed: ${name}` };
  }
  if (!context.allowedTools.includes(name)) {
    return { ok: false, code: 'TOOL_NOT_ALLOWED', message: `tool not available in this step: ${name}` };
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, code: 'INVALID_ARGS', message: 'arguments must be a JSON object' };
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
