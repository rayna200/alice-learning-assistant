import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { openDb } from '../server/db.mjs';
import { createOllamaEmbeddingProvider, loadEmbeddingConfig } from '../server/kb/embed.mjs';
import { searchKnowledge, getRetrievalConfig } from '../server/kb/retrieval.mjs';
import { createReranker, getRerankConfig } from '../server/kb/rerank.mjs';

const labelsPath = resolve('eval/retrieval-labels.json');
const rawLabels = await readFile(labelsPath, 'utf8');
const labels = JSON.parse(rawLabels);
const labelsHash = createHash('sha256').update(rawLabels).digest('hex');
const db = openDb(resolve(process.env.AGENT_DB || 'data/agent-skeleton.db'));
const provider = createOllamaEmbeddingProvider(loadEmbeddingConfig());
const reranker = createReranker(getRerankConfig());
await reranker.warmup();

const probeConfig = {
  ...getRetrievalConfig(),
  tFull: 2,
  tPartial: -1,
  tRerankFull: 2,
  tRerankPartial: -1,
  minTermCoverage: 0,
  minZeroTermCoverage: 0,
};

const features = [];
for (const testCase of labels.cases) {
  const result = await searchKnowledge(db, {
    query: testCase.query,
    topK: 6,
    provider,
    config: probeConfig,
    reranker,
  });
  const sections = result.hits.flatMap((hit) => [hit.section, hit.heading_path]);
  const expectedContains = testCase.expected_section_contains ?? [];
  const recall =
    expectedContains.length === 0
      ? null
      : expectedContains.some((needle) => sections.some((section) => section.includes(needle)));
  features.push({
    ...testCase,
    topDense: result.meta.top_dense_score,
    term: result.meta.term_coverage,
    rerankTop: result.meta.rerank?.top_score ?? null,
    hits: result.hits.length,
    recall,
  });
}

function predicted(row, denseFull, termMin, rerankFull, rerankPartial) {
  if (row.hits === 0) return 'zero';
  if (row.rerankTop != null) {
    if (
      row.rerankTop >= rerankFull &&
      row.topDense >= denseFull &&
      row.term >= termMin &&
      row.hits >= 2
    ) {
      return 'full';
    }
    return row.rerankTop >= rerankPartial ? 'partial' : 'zero';
  }
  if (row.topDense >= denseFull && row.term >= termMin) return 'full';
  if (row.topDense >= 0.45) return 'partial';
  return 'zero';
}

const grid = {
  denseFull: [0.55, 0.6, 0.65, 0.7],
  termMin: [0.2, 0.25, 0.3, 0.35],
  rerankFull: [0.8, 0.82, 0.85, 0.88, 0.9],
  rerankPartial: [0.15, 0.18, 0.2, 0.22, 0.25],
};

let best = null;
for (const denseFull of grid.denseFull) {
  for (const termMin of grid.termMin) {
    for (const rerankFull of grid.rerankFull) {
      for (const rerankPartial of grid.rerankPartial) {
        let score = 0;
        let falseFull = 0;
        const outcomes = [];
        for (const row of features) {
          const prediction = predicted(row, denseFull, termMin, rerankFull, rerankPartial);
          outcomes.push({ row, prediction });
          if (row.type === 'material_in') {
            score += prediction === 'full' ? 2 : 0;
            if (prediction === 'full' && row.recall === false) score -= 3;
          } else if (row.type === 'material_out') {
            score += prediction === 'zero' ? 2 : 0;
            if (prediction === 'full') {
              score -= 6;
              falseFull += 1;
            }
          } else if (row.type === 'partial') {
            score += prediction === 'partial' ? 2 : 0;
            if (prediction === 'full') {
              score -= 4;
              falseFull += 1;
            }
          } else if (row.type === 'hard_negative') {
            score += prediction !== 'full' ? 2 : 0;
            if (prediction === 'full') {
              score -= 6;
              falseFull += 1;
            }
          }
        }
        const candidate = { denseFull, termMin, rerankFull, rerankPartial, score, falseFull, outcomes };
        if (
          !best ||
          candidate.score > best.score ||
          (candidate.score === best.score && candidate.rerankFull > best.rerankFull)
        ) {
          best = candidate;
        }
      }
    }
  }
}

if (!best) throw new Error('CALIBRATION_FAILED');
const summary = best.outcomes.map(({ row, prediction }) => ({
  id: row.id,
  type: row.type,
  expected: row.expected_coverage,
  predicted: prediction,
  recall: row.recall,
  dense: row.topDense,
  term: row.term,
  rerank: row.rerankTop,
}));
const correct = summary.filter(
  (row) =>
    (row.type === 'material_in' && row.predicted === 'full') ||
    (row.type === 'material_out' && row.predicted === 'zero') ||
    (row.type === 'partial' && row.predicted === 'partial') ||
    (row.type === 'hard_negative' && row.predicted !== 'full'),
).length;

console.table(summary);
console.log({
  cases: summary.length,
  correct,
  accuracy: correct / summary.length,
  thresholds: {
    threshold_full: best.denseFull,
    threshold_partial: 0.45,
    rerank_full: best.rerankFull,
    rerank_partial: best.rerankPartial,
    min_term_coverage: best.termMin,
  },
});

if (!process.argv.includes('--dry-run')) {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO calibrations (id, kind, payload_json, labels_hash, calibrated_at)
     VALUES (?, 'retrieval', ?, ?, ?)`,
  ).run(
    `cal_${randomUUID()}`,
    JSON.stringify({
      threshold_full: best.denseFull,
      threshold_partial: 0.45,
      rerank_full: best.rerankFull,
      rerank_partial: best.rerankPartial,
      min_term_coverage: best.termMin,
      cases: summary.length,
      accuracy: correct / summary.length,
      source: 'eval/retrieval-labels.json',
    }),
    labelsHash,
    now,
  );
  console.log('CALIBRATION_WRITTEN', now);
}
