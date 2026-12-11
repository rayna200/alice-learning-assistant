import { performance } from 'node:perf_hooks';
import { buildTerms } from './chunk.mjs';
import { bufferToVector, createOllamaEmbeddingProvider, loadEmbeddingConfig } from './embed.mjs';
import { getIndexState } from './store.mjs';
import { safeJson } from './util.mjs';

const RETRIEVAL_DEFAULTS = {
  denseTop: 50,
  ftsTop: 50,
  rrfK: 60,
  topK: 6,
  sectionTop: 4,
  maxPerSection: 2,
  sectionTokenBudget: 1200,
  tFull: 0.60,
  tPartial: 0.45,
  tRerankFull: 0.82,
  tRerankPartial: 0.18,
  minTermCoverage: 0.2,
  minZeroTermCoverage: 0.15,
  maxCitations: 3,
  quoteChars: 120,
};

let defaultProvider = null;
export function getDefaultEmbeddingProvider() {
  if (!defaultProvider) defaultProvider = createOllamaEmbeddingProvider(loadEmbeddingConfig());
  return defaultProvider;
}

export function getRetrievalConfig(env = process.env) {
  const value = (name, fallback) => {
    const parsed = Number(env[name]);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    ...RETRIEVAL_DEFAULTS,
    tFull: value('RETRIEVAL_T_FULL', RETRIEVAL_DEFAULTS.tFull),
    tPartial: value('RETRIEVAL_T_PARTIAL', RETRIEVAL_DEFAULTS.tPartial),
    tRerankFull: value('RETRIEVAL_RERANK_FULL', RETRIEVAL_DEFAULTS.tRerankFull),
    tRerankPartial: value('RETRIEVAL_RERANK_PARTIAL', RETRIEVAL_DEFAULTS.tRerankPartial),
  };
}

export function getRetrievalCalibration(db) {
  const row = db
    .prepare(
      `SELECT payload_json, calibrated_at, labels_hash
       FROM calibrations WHERE kind = 'retrieval'
       ORDER BY calibrated_at DESC LIMIT 1`,
    )
    .get();
  if (!row) return null;
  const payload = safeJson(row.payload_json, {});
  const full = Number(payload.threshold_full ?? payload.t_full);
  const partial = Number(payload.threshold_partial ?? payload.t_partial);
  if (!Number.isFinite(full) || !Number.isFinite(partial)) return null;
  const rerankFull = Number(payload.rerank_full ?? payload.t_rerank_full);
  const rerankPartial = Number(payload.rerank_partial ?? payload.t_rerank_partial);
  return {
    calibrated: true,
    thresholds: {
      full,
      partial,
      ...(Number.isFinite(rerankFull) ? { rerank_full: rerankFull } : {}),
      ...(Number.isFinite(rerankPartial) ? { rerank_partial: rerankPartial } : {}),
    },
    calibrated_at: row.calibrated_at,
    labels_hash: row.labels_hash,
    payload,
  };
}

function addWarning(warnings, code) {
  if (!warnings.includes(code)) warnings.push(code);
}

function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

function scopeSql(nodeScope) {
  return nodeScope
    ? `AND c.section_id IN (
         SELECT section_id FROM node_mappings
         WHERE node_id = ? AND status IN ('auto','confirmed')
       )`
    : '';
}

function scopeParams(nodeScope) {
  return nodeScope ? [nodeScope] : [];
}

function denseCandidates(db, { queryVector, active, nodeScope, now, limit }) {
  const rows = db
    .prepare(
      `SELECT c.id AS chunk_id, c.section_id, c.document_version_id,
              c.text, c.embedding_text, c.token_count, c.char_start, c.char_end,
              s.heading_path, s.title AS section_title,
              ch.id AS chapter_id, ch.title AS chapter_title,
              m.id AS material_id, m.title AS material_title, m.trust_tier,
              col.id AS collection_id, col.title AS collection_title,
              m.published_at, m.fetched_at, m.expires_at,
              ce.vector
       FROM chunks c
       JOIN sections s ON s.id = c.section_id
       JOIN chapters ch ON ch.id = s.chapter_id
       JOIN materials m ON m.id = ch.material_id
       LEFT JOIN collections col ON col.id = m.collection_id
       JOIN document_versions dv ON dv.id = c.document_version_id
       JOIN chunk_embeddings ce
         ON ce.chunk_id = c.id
        AND ce.embedding_version = ?
        AND ce.model = ?
        AND ce.dim = ?
        AND ce.status = 'active'
       WHERE dv.is_current = 1 AND dv.status = 'ready'
         AND m.kind = 'base' AND m.status = 'ready'
         AND m.deleted_at IS NULL AND m.role <> 'artifact'
         AND s.status = 'active'
         AND (m.expires_at IS NULL OR m.expires_at > ?)
         ${scopeSql(nodeScope)}
       LIMIT 5000`,
    )
    .all(active.version, active.model, active.dim, now, ...scopeParams(nodeScope));

  return rows
    .map((row) => {
      const vector = bufferToVector(row.vector);
      const { vector: _vector, ...rest } = row;
      return { ...rest, dense_score: dot(queryVector, vector) };
    })
    .sort((a, b) => b.dense_score - a.dense_score || a.chunk_id.localeCompare(b.chunk_id))
    .slice(0, limit);
}

function ftsMatchExpression(query) {
  const terms = buildTerms(query).split(/\s+/u).filter(Boolean);
  if (terms.length === 0) return null;
  return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(' OR ');
}

function lexicalCandidates(db, { query, nodeScope, now, limit }) {
  const match = ftsMatchExpression(query);
  if (!match) return [];
  const rows = db
    .prepare(
      `SELECT c.id AS chunk_id, c.section_id, c.document_version_id,
              c.text, c.embedding_text, c.token_count, c.char_start, c.char_end,
              s.heading_path, s.title AS section_title,
              ch.id AS chapter_id, ch.title AS chapter_title,
              m.id AS material_id, m.title AS material_title, m.trust_tier,
              col.id AS collection_id, col.title AS collection_title,
              m.published_at, m.fetched_at, m.expires_at,
              bm25(chunk_fts) AS fts_rank
       FROM chunk_fts
       JOIN chunks c ON c.id = chunk_fts.chunk_id
       JOIN sections s ON s.id = c.section_id
       JOIN chapters ch ON ch.id = s.chapter_id
       JOIN materials m ON m.id = ch.material_id
       LEFT JOIN collections col ON col.id = m.collection_id
       JOIN document_versions dv ON dv.id = c.document_version_id
       WHERE chunk_fts MATCH ?
         AND dv.is_current = 1 AND dv.status = 'ready'
         AND m.kind = 'base' AND m.status = 'ready'
         AND m.deleted_at IS NULL AND m.role <> 'artifact'
         AND s.status = 'active'
         AND (m.expires_at IS NULL OR m.expires_at > ?)
         ${scopeSql(nodeScope)}
       ORDER BY fts_rank ASC, c.id ASC
       LIMIT ?`,
    )
    .all(match, now, ...scopeParams(nodeScope), limit);
  return rows;
}

function toHit(row) {
  return {
    chunk_id: row.chunk_id,
    section_id: row.section_id,
    chapter_id: row.chapter_id,
    document_version_id: row.document_version_id,
    material_id: row.material_id,
    material_title: row.material_title,
    collection_id: row.collection_id ?? null,
    collection_title: row.collection_title ?? row.material_title,
    chapter: row.chapter_title,
    section: row.section_title,
    heading: row.heading_path,
    heading_path: row.heading_path,
    page: null,
    text: row.text,
    char_start: row.char_start,
    char_end: row.char_end,
    token_count: row.token_count,
    dense_score: row.dense_score ?? null,
    document_kind: 'base',
    trust_tier: row.trust_tier,
    published_at: row.published_at,
    fetched_at: row.fetched_at,
    expires_at: row.expires_at,
  };
}

function fuse(dense, lexical, rrfK) {
  const map = new Map();
  const add = (row, rank) => {
    const id = row.chunk_id;
    if (!map.has(id)) map.set(id, { ...toHit(row), rrf_score: 0, dense_rank: null, lexical_rank: null });
    const entry = map.get(id);
    entry.rrf_score += 1 / (rrfK + rank);
    if (rank && Number.isFinite(row.dense_score)) entry.dense_rank = rank;
  };
  dense.forEach((row, index) => add(row, index + 1));
  lexical.forEach((row, index) => {
    const id = row.chunk_id;
    if (!map.has(id)) map.set(id, { ...toHit(row), rrf_score: 0, dense_rank: null, lexical_rank: null });
    const entry = map.get(id);
    entry.rrf_score += 1 / (rrfK + index + 1);
    entry.lexical_rank = index + 1;
  });
  return [...map.values()]
    .map((entry) => ({ ...entry, score: entry.rrf_score }))
    .sort(
      (a, b) => b.rrf_score - a.rrf_score || a.chunk_id.localeCompare(b.chunk_id),
    );
}

function dedupeRanked(ranked) {
  const seen = new Set();
  const seenTexts = [];
  return ranked.filter((hit) => {
    const key = String(hit.text ?? '').replace(/\s+/gu, ' ').trim().toLowerCase();
    if (!key) return true;
    if (seen.has(key)) return false;
    if (
      key.length >= 80 &&
      seenTexts.some(
        (previous) =>
          previous.length >= 80 && (previous.includes(key) || key.includes(previous)),
      )
    ) {
      return false;
    }
    seen.add(key);
    seenTexts.push(key);
    return true;
  });
}

function aggregateSections(ranked, { sectionTop, maxPerSection, topK }) {
  const sectionMap = new Map();
  for (const hit of ranked) {
    if (!sectionMap.has(hit.section_id)) {
      sectionMap.set(hit.section_id, { section_id: hit.section_id, hits: [], score: 0 });
    }
    sectionMap.get(hit.section_id).hits.push(hit);
  }
  const hitScore = (hit) => hit.rerank_score ?? hit.score ?? hit.rrf_score;
  const sections = [...sectionMap.values()].map((section) => {
    const sorted = [...section.hits].sort(
      (a, b) => hitScore(b) - hitScore(a) || a.chunk_id.localeCompare(b.chunk_id),
    );
    const top = sorted.slice(0, 2).map(hitScore);
    const score = top[0] + 0.1 * (top.reduce((sum, value) => sum + value, 0) / top.length);
    const topDense = Math.max(...sorted.map((hit) => hit.dense_score ?? -Infinity));
    return { ...section, hits: sorted, score, top_dense: Number.isFinite(topDense) ? topDense : null };
  });
  sections.sort(
    (a, b) =>
      b.score - a.score ||
      (b.top_dense ?? -1) - (a.top_dense ?? -1) ||
      a.section_id.localeCompare(b.section_id),
  );
  const selected = sections.slice(0, sectionTop);
  const hits = [];
  for (const section of selected) {
    hits.push(...section.hits.slice(0, maxPerSection));
  }
  return { sections: selected, hits: hits.slice(0, topK) };
}

function collectSections(db, sectionIds, { sectionTokenBudget }) {
  if (sectionIds.length === 0) return new Map();
  const placeholders = sectionIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT s.id AS section_id, s.heading_path, s.title, s.char_start, s.char_end,
              s.token_count, dv.normalized_text
       FROM sections s
       JOIN document_versions dv ON dv.id = s.document_version_id
       WHERE s.id IN (${placeholders})`,
    )
    .all(...sectionIds);
  return new Map(
    rows.map((row) => [
      row.section_id,
      {
        section_id: row.section_id,
        heading_path: row.heading_path,
        title: row.title,
        token_count: row.token_count,
        display_text: row.normalized_text.slice(row.char_start, row.char_end),
        context_truncated: row.token_count > sectionTokenBudget,
      },
    ]),
  );
}

function makeQuote(text, maxChars) {
  const source = String(text ?? '').trim();
  if (!source) return '';
  if (source.length <= maxChars) return source;
  const cut = source.slice(0, maxChars);
  const candidates = ['。', '！', '？', '；', '.', '!', '?', ';'];
  let best = -1;
  for (const marker of candidates) best = Math.max(best, cut.lastIndexOf(marker));
  return best >= 40 ? cut.slice(0, best + 1) : cut;
}

export function validateCitations(citations, hits) {
  const byId = new Map(hits.map((hit) => [hit.chunk_id, hit]));
  const valid = [];
  const invalid = [];
  for (const citation of citations ?? []) {
    const hit = byId.get(citation.chunk_id);
    if (!hit || !String(hit.text).includes(String(citation.quote))) invalid.push(citation);
    else valid.push(citation);
  }
  return { valid, invalid };
}

export function buildCitations(hits, { max = 3, quoteChars = 120 } = {}) {
  const citations = [];
  const seenSections = new Set();
  for (const hit of hits) {
    if (seenSections.has(hit.section_id)) continue;
    const quote = makeQuote(hit.text, quoteChars);
    if (!quote || !String(hit.text).includes(quote)) continue;
    citations.push({
      kind: 'material',
      chunk_id: hit.chunk_id,
      heading: hit.heading_path,
      quote,
      material_id: hit.material_id,
      material_title: hit.material_title,
      collection_id: hit.collection_id ?? null,
      collection_title: hit.collection_title ?? hit.material_title,
      chapter_id: hit.chapter_id,
      chapter: hit.chapter,
      section_id: hit.section_id,
      section: hit.section,
      heading_path: hit.heading_path,
      page: hit.page,
      document_version_id: hit.document_version_id,
      char_start: hit.char_start,
      char_end: hit.char_end,
    });
    seenSections.add(hit.section_id);
    if (citations.length >= max) break;
  }
  return citations;
}

function termCoverageFor(hit, terms) {
  if (!hit || terms.length === 0) return 0;
  const haystack = `${hit.text ?? ''} ${hit.heading_path ?? ''} ${hit.collection_title ?? ''}`.toLowerCase();
  return terms.filter((term) => haystack.includes(term.toLowerCase())).length / terms.length;
}

function coverageFor(topDenseScore, hits, thresholds, termCoverage, cfg, rerankScore = null) {
  if (hits.length === 0) return 'zero';
  if (Number.isFinite(rerankScore)) {
    if (
      rerankScore >= (thresholds.rerank_full ?? cfg.tRerankFull) &&
      topDenseScore >= thresholds.full &&
      termCoverage >= cfg.minTermCoverage &&
      hits.length >= 2
    ) {
      return 'full';
    }
    if (rerankScore >= (thresholds.rerank_partial ?? cfg.tRerankPartial)) return 'partial';
    return 'zero';
  }
  if (termCoverage < cfg.minZeroTermCoverage) return 'zero';
  if (topDenseScore == null) return 'partial';
  if (
    topDenseScore >= thresholds.full &&
    termCoverage >= cfg.minTermCoverage &&
    hits.length >= 2
  ) {
    return 'full';
  }
  if (topDenseScore >= thresholds.partial) return 'partial';
  return 'zero';
}

export async function searchKnowledge(db, {
  query,
  nodeId = null,
  topK = RETRIEVAL_DEFAULTS.topK,
  provider = null,
  config = null,
  reranker = null,
} = {}) {
  const started = performance.now();
  const cfg = { ...RETRIEVAL_DEFAULTS, ...(config ?? {}) };
  const effectiveTopK = Math.max(1, Number(topK) || cfg.topK);
  const warnings = [];
  const active = getIndexState(db, 'active_embedding_version');
  const calibration = getRetrievalCalibration(db);
  if (!calibration) addWarning(warnings, 'RETRIEVAL_UNCALIBRATED');
  const thresholdConfig = calibration?.thresholds ?? { full: cfg.tFull, partial: cfg.tPartial };
  const queryTerms = buildTerms(query).split(/\s+/u).filter(Boolean);
  const now = new Date().toISOString();

  let nodeScope = null;
  if (nodeId) {
    const mapped = db
      .prepare(
        `SELECT COUNT(*) AS n FROM node_mappings
         WHERE node_id = ? AND status IN ('auto','confirmed')`,
      )
      .get(nodeId).n;
    if (mapped === 0) addWarning(warnings, 'MAPPING_ABSENT');
    else nodeScope = nodeId;
  }

  const embeddingProvider = provider ?? getDefaultEmbeddingProvider();
  let queryVector = null;
  if (!active) {
    addWarning(warnings, 'EMBEDDING_INDEX_MISSING');
    addWarning(warnings, 'RETRIEVAL_DEGRADED');
  } else if (embeddingProvider.model !== active.model || embeddingProvider.dim !== active.dim) {
    addWarning(warnings, 'EMBEDDING_MODEL_MISMATCH');
    addWarning(warnings, 'RETRIEVAL_DEGRADED');
  } else {
    try {
      queryVector = await embeddingProvider.embedOne(query);
    } catch {
      addWarning(warnings, 'RETRIEVAL_DEGRADED');
    }
  }

  let dense = [];
  if (queryVector && active) {
    try {
      dense = denseCandidates(db, {
        queryVector,
        active,
        nodeScope,
        now,
        limit: cfg.denseTop,
      });
    } catch {
      addWarning(warnings, 'DENSE_RETRIEVAL_FAILED');
    }
  }

  let lexical = [];
  try {
    lexical = lexicalCandidates(db, {
      query,
      nodeScope,
      now,
      limit: cfg.ftsTop,
    });
  } catch {
    addWarning(warnings, 'LEXICAL_RETRIEVAL_FAILED');
  }

  let usedScope = nodeScope;
  if (nodeScope && dense.length === 0 && lexical.length === 0) {
    addWarning(warnings, 'MAPPING_EMPTY');
    usedScope = null;
    if (queryVector && active) {
      dense = denseCandidates(db, { queryVector, active, nodeScope: null, now, limit: cfg.denseTop });
    }
    lexical = lexicalCandidates(db, { query, nodeScope: null, now, limit: cfg.ftsTop });
  }

  const fused = fuse(dense, lexical, cfg.rrfK);
  let ranked = dedupeRanked(fused);
  const topDenseScore = dense.length > 0 ? dense[0].dense_score : null;
  const termCoverage = Math.max(
    0,
    ...ranked.slice(0, 3).map((hit) => termCoverageFor(hit, queryTerms)),
  );
  let rerankMeta = { enabled: false };
  if (reranker && ranked.length > 0) {
    try {
      const result = await reranker.rerank(query, ranked);
      const reranked = result?.hits ?? [];
      const rerankedIds = new Set(reranked.map((hit) => hit.chunk_id));
      ranked = [...reranked, ...ranked.filter((hit) => !rerankedIds.has(hit.chunk_id))];
      rerankMeta = { ...(result?.meta ?? {}), enabled: true, degraded: false };
    } catch (error) {
      addWarning(warnings, 'RERANK_DEGRADED');
      rerankMeta = {
        enabled: true,
        degraded: true,
        model: reranker.model ?? null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  const coverage = coverageFor(
    topDenseScore,
    ranked,
    thresholdConfig,
    termCoverage,
    cfg,
    rerankMeta.top_score ?? null,
  );
  const { sections: aggregatedSections, hits } = aggregateSections(ranked, {
    sectionTop: cfg.sectionTop,
    maxPerSection: cfg.maxPerSection,
    topK: effectiveTopK,
  });
  const sectionMeta = collectSections(
    db,
    aggregatedSections.map((section) => section.section_id),
    { sectionTokenBudget: cfg.sectionTokenBudget },
  );
  const sections = aggregatedSections.map((section) => ({
    ...sectionMeta.get(section.section_id),
    score: section.score,
    top_dense: section.top_dense,
    hits: section.hits.slice(0, cfg.maxPerSection),
  }));

  const citations = coverage === 'zero'
    ? []
    : buildCitations(hits, { max: cfg.maxCitations, quoteChars: cfg.quoteChars });
  const { invalid } = validateCitations(citations, hits);
  if (invalid.length > 0) addWarning(warnings, 'CITATION_INVALID');
  const visibleHits = coverage === 'zero' ? [] : hits;
  const visibleSections = coverage === 'zero' ? [] : sections;

  return {
    query,
    coverage,
    calibrated: Boolean(calibration),
    warnings,
    hits: visibleHits,
    sections: visibleSections,
    citations,
    meta: {
      elapsed_ms: Math.round(performance.now() - started),
      top_dense_score: topDenseScore,
      term_coverage: termCoverage,
      thresholds: thresholdConfig,
      calibrated_at: calibration?.calibrated_at ?? null,
      embedding_version: active?.version ?? null,
      node_scope: usedScope,
      requested_node_id: nodeId ?? null,
      requested_top_k: effectiveTopK,
      returned_hits: hits.length,
      rerank: rerankMeta,
      candidates: {
        dense: dense.length,
        lexical: lexical.length,
        reranked: rerankMeta.candidates_out ?? 0,
        fused: fused.length,
        deduped: ranked.length,
      },
      debug_hits: coverage === 'zero' ? hits.slice(0, effectiveTopK) : [],
    },
  };
}

export function readSection(db, sectionId, { maxChars = 4000 } = {}) {
  if (!sectionId || typeof sectionId !== 'string') return null;
  const row = db
    .prepare(
      `SELECT s.id AS section_id, s.title AS section_title, s.heading_path,
              s.char_start, s.char_end, s.page_start, s.page_end, s.token_count,
              s.status AS section_status,
              ch.id AS chapter_id, ch.title AS chapter_title,
              m.id AS material_id, m.title AS material_title,
              m.status AS material_status, m.role, m.deleted_at,
              dv.id AS document_version_id, dv.is_current,
              dv.status AS version_status, dv.normalized_text
       FROM sections s
       JOIN chapters ch ON ch.id = s.chapter_id
       JOIN materials m ON m.id = ch.material_id
       JOIN document_versions dv ON dv.id = s.document_version_id
       WHERE s.id = ?`,
    )
    .get(sectionId);
  if (!row) return null;
  if (row.section_status !== 'active' || row.is_current !== 1) return null;
  if (row.version_status !== 'ready' || row.material_status !== 'ready') return null;
  if (row.role === 'artifact' || row.deleted_at) return null;

  const fullText = row.normalized_text.slice(row.char_start, row.char_end);
  const truncated = fullText.length > maxChars;
  const chunks = db
    .prepare(
      `SELECT id AS chunk_id, ordinal, text, page_start, page_end,
              char_start, char_end, token_count
       FROM chunks WHERE section_id = ? ORDER BY ordinal ASC`,
    )
    .all(sectionId);

  return {
    section_id: row.section_id,
    document_version_id: row.document_version_id,
    material_id: row.material_id,
    material_title: row.material_title,
    chapter_id: row.chapter_id,
    chapter: row.chapter_title,
    section: row.section_title,
    heading_path: row.heading_path,
    page: row.page_start ?? null,
    text: truncated ? fullText.slice(0, maxChars) : fullText,
    truncated,
    token_count: row.token_count,
    chunks: chunks.map((chunk) => ({
      chunk_id: chunk.chunk_id,
      ordinal: chunk.ordinal,
      text: chunk.text,
      page: chunk.page_start ?? null,
      char_start: chunk.char_start,
      char_end: chunk.char_end,
      token_count: chunk.token_count,
    })),
  };
}
