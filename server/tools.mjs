import { WEB_RESULTS, QUIZ_FIXTURES, MATERIAL_CHUNKS } from './fixtures.mjs';
import { addPendingPlanChange, getPlanItems, getMemory, upsertMemory } from './db.mjs';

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

function scoreChunk(chunk, queryTerms, nodeId) {
  const text = chunk.text.toLowerCase();
  let score = 0;
  for (const term of queryTerms) {
    if (text.includes(term)) score += term.length >= 4 ? 3 : 1;
    if (chunk.section.toLowerCase().includes(term)) score += 2;
    if (chunk.chapter.toLowerCase().includes(term)) score += 1;
  }
  if (nodeId && chunk.node_id === nodeId) score += 3;
  return score;
}

export function searchMaterials({ query, nodeId = null, topK = 6 }) {
  const queryTerms = terms(query);
  const scored = MATERIAL_CHUNKS.map((chunk) => ({
    ...chunk,
    score: scoreChunk(chunk, queryTerms, nodeId),
  }))
    .filter((chunk) => chunk.score > 0)
    .sort((a, b) => b.score - a.score || a.material_id.localeCompare(b.material_id))
    .slice(0, topK);

  if (scored.length === 0 && nodeId) {
    return MATERIAL_CHUNKS.filter((chunk) => chunk.node_id === nodeId).slice(0, topK);
  }
  return scored;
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

export function startQuiz({ nodeId }) {
  return QUIZ_FIXTURES[nodeId] ?? null;
}
