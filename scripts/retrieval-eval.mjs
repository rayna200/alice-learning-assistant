import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { openDb } from '../server/db.mjs';
import { createOllamaEmbeddingProvider, loadEmbeddingConfig } from '../server/kb/embed.mjs';
import { searchKnowledge, validateCitations } from '../server/kb/retrieval.mjs';
import { createReranker, getRerankConfig } from '../server/kb/rerank.mjs';

const dbPath = resolve(process.env.AGENT_DB || 'data/agent-skeleton.db');
const strict = process.argv.includes('--strict');
const strictCoverage = process.argv.includes('--strict-coverage');
const labelsArgIndex = process.argv.indexOf('--labels');
const labelsPath = resolve(
  labelsArgIndex >= 0 && process.argv[labelsArgIndex + 1]
    ? process.argv[labelsArgIndex + 1]
    : 'eval/retrieval-labels.json',
);
const labels = JSON.parse(await readFile(labelsPath, 'utf8'));
const db = openDb(dbPath);
const provider = createOllamaEmbeddingProvider(loadEmbeddingConfig());
const reranker = process.argv.includes('--no-rerank')
  ? null
  : createReranker(getRerankConfig());
if (reranker) await reranker.warmup();

await searchKnowledge(db, {
  query: 'warmup',
  topK: 1,
  provider,
  reranker,
});

const rows = [];
let citationTotal = 0;
let citationValid = 0;
const failures = [];
const coverageMismatches = [];

for (const testCase of labels.cases) {
  const result = await searchKnowledge(db, {
    query: testCase.query,
    topK: 6,
    provider,
    reranker,
  });
  const sections = result.hits.flatMap((hit) => [hit.section, hit.heading_path]);
  const expectedSections = testCase.expected_sections ?? [];
  const expectedContains = testCase.expected_section_contains ?? [];
  const recall = expectedSections.length === 0 && expectedContains.length === 0
    ? null
    : expectedSections.some((section) => sections.includes(section)) ||
      expectedContains.some((needle) => sections.some((section) => section.includes(needle)));
  const coverageOk = testCase.expected_coverage === 'not_full'
    ? result.coverage !== 'full'
    : result.coverage === testCase.expected_coverage;
  const citationCheck = validateCitations(result.citations, result.hits);
  citationTotal += result.citations.length;
  citationValid += citationCheck.valid.length;
  if (citationCheck.invalid.length > 0) failures.push(`${testCase.id}: CITATION_INVALID`);
  if (recall === false && testCase.type === 'material_in') failures.push(`${testCase.id}: MISS`);
  if (testCase.type === 'material_out' && result.coverage !== 'zero') {
    failures.push(`${testCase.id}: material_out coverage ${result.coverage}`);
  }
  if (testCase.type === 'hard_negative' && result.coverage === 'full') {
    failures.push(`${testCase.id}: hard negative marked full`);
  }
  if (!coverageOk && testCase.type !== 'material_out' && testCase.type !== 'hard_negative') {
    coverageMismatches.push(`${testCase.id}: ${result.coverage} != ${testCase.expected_coverage}`);
  }
  rows.push({
    id: testCase.id,
    type: testCase.type,
    coverage: result.coverage,
    expected: testCase.expected_coverage,
    recall,
    citations: result.citations.length,
    top_dense: result.meta.top_dense_score,
    term: result.meta.term_coverage,
    rerank_top: result.meta.rerank?.top_score ?? null,
    lexical: result.meta.candidates.lexical,
    ms: result.meta.elapsed_ms,
    rerank_ms: result.meta.rerank?.latency_ms ?? null,
  });
}

const byType = (type) => rows.filter((row) => row.type === type);
const inRows = byType('material_in');
const outRows = byType('material_out');
const partialRows = byType('partial');
const hardRows = byType('hard_negative');
const recallRate = inRows.filter((row) => row.recall).length / Math.max(1, inRows.length);
const outZeroRate = outRows.filter((row) => row.coverage === 'zero').length / Math.max(1, outRows.length);
const partialRate = partialRows.filter((row) => row.coverage === 'partial').length / Math.max(1, partialRows.length);
const hardNotFull = hardRows.filter((row) => row.coverage !== 'full').length / Math.max(1, hardRows.length);
const times = rows.map((row) => row.ms).sort((a, b) => a - b);
const p50 = times[Math.floor(times.length / 2)] ?? null;
const citationAccuracy = citationTotal === 0 ? 1 : citationValid / citationTotal;

console.table(rows);
console.log({
  corpus: labels.corpus,
  calibrated: Boolean(labels.calibrated),
  recall_at_6: recallRate,
  material_out_zero_rate: outZeroRate,
  partial_rate: partialRate,
  hard_negative_not_full_rate: hardNotFull,
  citation_accuracy: citationAccuracy,
  p50_ms: p50,
  failures,
  coverage_mismatches: coverageMismatches,
});

if (strict && failures.length > 0) process.exit(1);
if (strictCoverage && coverageMismatches.length > 0) process.exit(1);
