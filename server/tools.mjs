import { WEB_RESULTS, QUIZ_FIXTURES, INTERVIEW_FIXTURES } from './fixtures.mjs';
import { addPendingPlanChange, getPlanItems, getMemory, upsertMemory, listChunks, listChunkEmbeddings } from './db.mjs';
import { embedQuery, cosineSimilarity } from './embeddings.mjs';

const NODE_TERMS = {
  'llm-basics': ['llm', 'token', '上下文窗口', '温度', '预测'],
  prompting: ['提示词', 'prompt', '角色', '约束', '示例'],
  'context-and-rag': ['rag', '检索', '上下文', '引用', 'chunk', 'embedding'],
  'tool-use': ['工具', '调用', '参数', '返回', '出错'],
  'agent-loop': ['agent', '循环', '计划', '行动', '观察', '修正'],
  memory: ['记忆', '短期', '长期', '摘要', '薄弱点'],
  planning: ['规划', '拆解', '步骤', '重试', '换路'],
  'multi-agent': ['多agent', '分工', '交接', '协作'],
  'eval-and-guardrails': ['评估', '护栏', '幻觉', '越权', '成本', '延迟'],
  'business-and-product': ['业务', '产品', '客户', '场景', '价值'],
};

function terms(text) {
  const cleaned = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const words = cleaned.split(/\s+/).filter((w) => w.length >= 2);
  const result = new Set(words);
  for (const word of words) {
    if (/[\p{Script=Han}]/u.test(word) && [...word].length > 2) {
      const chars = [...word];
      for (let i = 0; i < chars.length - 1; i += 1) result.add(chars[i] + chars[i + 1]);
    }
  }
  return [...result];
}

function countOccurrences(text, term) {
  if (!term) return 0;
  let count = 0;
  let index = text.indexOf(term);
  while (index >= 0) {
    count += 1;
    index = text.indexOf(term, index + term.length);
  }
  return count;
}

function toFloat32(buffer) {
  if (!buffer) return null;
  return new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
}

export async function searchMaterials({ db, query, nodeId = null, topK = 6 }) {
  const chunks = listChunks(db);
  if (chunks.length === 0) return [];

  const queryTerms = terms(query);
  const nodeTerms = nodeId ? NODE_TERMS[nodeId] ?? [] : [];
  const lexicalScores = chunks.map((chunk) => {
    const text = `${chunk.text} ${chunk.section_title} ${chunk.chapter_title}`.toLowerCase();
    let score = 0;
    for (const term of queryTerms) {
      score += countOccurrences(text, term);
      if (chunk.section_title.toLowerCase().includes(term)) score += 2;
      if (chunk.chapter_title.toLowerCase().includes(term)) score += 1;
    }
    for (const term of nodeTerms) {
      if (text.includes(term)) score += 2;
    }
    return score;
  });
  const maxLexical = Math.max(0, ...lexicalScores);

  let queryVector = null;
  try {
    queryVector = await embedQuery(query);
  } catch {
    queryVector = null;
  }
  const embeddings = new Map(
    listChunkEmbeddings(db).map((row) => [row.chunk_id, toFloat32(row.vector)]),
  );

  const scored = chunks.map((chunk, index) => {
    const lexical = maxLexical > 0 ? lexicalScores[index] / maxLexical : 0;
    const chunkVector = embeddings.get(chunk.id);
    const vector = queryVector && chunkVector ? cosineSimilarity(queryVector, chunkVector) : 0;
    const score = queryVector && chunkVector ? vector * 0.65 + lexical * 0.35 : lexical;
    return { chunk, score, lexical, vector };
  });

  scored.sort((left, right) => right.score - left.score);
  const top = scored[0];
  const hasLexicalHit = maxLexical > 0;
  const coverage =
    !top || top.score < 0.15 || (!hasLexicalHit && top.vector < 0.35)
      ? 'zero'
      : top.score < 0.35
        ? 'partial'
        : 'full';
  if (coverage === 'zero') return [];

  return scored.slice(0, topK).map(({ chunk, score }) => ({
    chunk_id: chunk.id,
    material_id: chunk.material_id,
    material_title: chunk.material_title,
    chapter: chunk.chapter_title,
    section: chunk.section_title,
    page: chunk.page,
    text: chunk.text,
    score: Math.round(score * 1000) / 1000,
    coverage,
  }));
}

export function searchWeb({ query }) {
  const queryTerms = terms(query);
  const scored = WEB_RESULTS.map((item) => {
    const text = `${item.title} ${item.snippet}`.toLowerCase();
    let score = 0;
    for (const term of queryTerms) if (text.includes(term)) score += 1;
    return { ...item, score };
  }).sort((a, b) => b.score - a.score);
  return scored[0]?.score > 0 ? scored.slice(0, 2) : WEB_RESULTS.slice(0, 2);
}

export function recall({ db, unit, conversation, scope = 'unit' }) {
  const order = scope === 'profile'
    ? [['profile', '1']]
    : scope === 'conversation'
      ? [['conversation', conversation.id], ['profile', '1']]
      : [['unit', unit.id], ['conversation', conversation.id], ['profile', '1']];
  const found = [];
  for (const [s, id] of order) {
    const memory = getMemory(db, s, id);
    if (memory) found.push(memory);
  }
  if (found.length === 0) return null;
  const weakPoints = [...new Set(found.flatMap((memory) => memory.weak_points ?? []))];
  return {
    summary: found[0].summary,
    weak_points: weakPoints,
    scopes: found.map((memory) => memory.scope),
  };
}

export function remember({ db, unit, conversation, note, weakPoints = [] }) {
  const id = upsertMemory(db, {
    scope: 'unit',
    scopeId: unit.id,
    summary: note,
    weakPoints,
  });
  upsertMemory(db, {
    scope: 'conversation',
    scopeId: conversation.id,
    summary: note,
    weakPoints,
  });
  return { memory_id: id, scope: 'unit', summary: note };
}

export function getPlan({ db, range = 'today' }) {
  return getPlanItems(db, { range });
}

export function updatePlan({ db, unit, change }) {
  const id = addPendingPlanChange(db, { unitId: unit.id, change });
  return {
    status: 'pending_confirmation',
    request_id: id,
    message: '计划变更已记录，等用户确认后才生效。',
  };
}

export function startQuiz({ nodeId, index = 0 }) {
  const bank = QUIZ_FIXTURES[nodeId] ?? [];
  if (bank.length === 0) return null;
  const safeIndex = ((index % bank.length) + bank.length) % bank.length;
  return { ...bank[safeIndex], index: safeIndex, total: bank.length };
}

export function startInterview({ nodeId, index = 0 }) {
  const bank = INTERVIEW_FIXTURES[nodeId] ?? [];
  if (bank.length === 0) return null;
  const safeIndex = ((index % bank.length) + bank.length) % bank.length;
  return { ...bank[safeIndex], index: safeIndex, total: bank.length };
}

export function scoreAnswer({ expected, keywords = [], answer }) {
  const normalized = String(answer ?? '').toLowerCase().replace(/\s+/g, '');
  const points = (keywords.length > 0 ? keywords : terms(expected)).filter(Boolean);
  const matched = points.filter((point) => normalized.includes(String(point).toLowerCase().replace(/\s+/g, '')));
  const missed = points.filter((point) => !matched.includes(point));
  const score = points.length > 0 ? matched.length / points.length : 0;
  return {
    score: Math.round(score * 100) / 100,
    passed: score >= 0.6,
    matched,
    missed,
    expected,
  };
}
