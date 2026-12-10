import { resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import {
  freshDb,
  createConversation,
  createUnit,
  getChunksByIds,
} from '../server/db.mjs';
import { createUploadedMaterial } from '../server/kb/store.mjs';
import { createOllamaEmbeddingProvider, loadEmbeddingConfig } from '../server/kb/embed.mjs';
import { processNextIngestRun } from '../server/kb/ingest.mjs';
import { createGroundedQuizSession } from '../server/quiz.mjs';
import { judgeQuestion, JUDGE_MODEL } from '../server/providers/ollama.mjs';

const DB_PATH = resolve('data/quiz-quality-eval.db');
const MATERIAL_PATH = resolve('data/test-materials/rag-product.md');
const REPORT_PATH = resolve('data/eval/quiz-quality-v1.json');

if (!process.env.JUDGE_BASE_URL && process.env.ALLOW_OLLAMA_JUDGE !== '1') {
  console.error(
    'JUDGE_BASE_URL/JUDGE_API_KEY/JUDGE_MODEL not set. Configure an API judge, or set ALLOW_OLLAMA_JUDGE=1 for interim 3b.',
  );
  process.exit(1);
}

const db = freshDb(DB_PATH);
const created = createUploadedMaterial(db, {
  id: 'mat_eval_rag',
  title: 'RAG 产品化指南',
  filename: 'rag-product.md',
  format: 'md',
  sizeBytes: 0,
  textChars: null,
  contentHash: `eval-hash-${Date.now()}`,
  storedPath: MATERIAL_PATH,
  collectionTitle: 'RAG 产品化指南',
});
const provider = createOllamaEmbeddingProvider(loadEmbeddingConfig(process.env));
let ingestResult = null;
while (await processNextIngestRun(db, provider)) {
  ingestResult = 'ok';
}
console.log('ingest:', { material: created.material.id, result: ingestResult });
const material = db.prepare('SELECT * FROM materials WHERE id = ?').get('mat_eval_rag');
if (material.status !== 'ready') {
  throw new Error(`INGEST_FAILED: ${material.error_code ?? material.status} ${material.error_message ?? ''}`);
}

const sessions = [];
for (let index = 0; index < 2; index += 1) {
  const conversationId = createConversation(db, { title: `Eval session ${index + 1}` });
  const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
  const unit = db.prepare('SELECT * FROM learning_units WHERE id = ?').get(unitId);
  console.log(`generating session ${index + 1}/2 ...`);
  let session = null;
  for (let attempt = 0; attempt < 2 && !session; attempt += 1) {
    try {
      session = await createGroundedQuizSession(db, {
        unit,
        nodeId: 'context-and-rag',
        profile: { perspective: '产品/方案视角', pace: '慢一点' },
      });
    } catch (error) {
      console.error(`session ${index + 1} attempt ${attempt + 1} failed:`, error instanceof Error ? error.message : error);
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  if (!session) throw new Error(`session ${index + 1} generation failed`);
  sessions.push(session);
  console.log(`session ${index + 1}: ${session.questions.length} questions, model=${session.model}`);
}

const cases = [];
let typeCorrect = 0;
let understanding = 0;
let index = 0;
for (const session of sessions) {
  for (const question of session.questions) {
    index += 1;
    const chunks = getChunksByIds(db, question.source_chunk_ids);
    const judged = await judgeQuestion({
      question: question.public.question,
      sourceTexts: chunks.map((chunk) => chunk.text),
    });
    const correct = judged.actual_type === question.type;
    if (correct) typeCorrect += 1;
    if (judged.understanding) understanding += 1;
    const testCase = {
      session_id: session.id,
      unit_id: session.unit_id,
      question_id: question.id,
      intended_type: question.type,
      actual_type: judged.actual_type,
      main_ask: judged.main_ask,
      type_correct: correct,
      understanding: judged.understanding,
      rationale: judged.rationale,
      judge_prompt_version: judged.prompt_version,
      judge_provider: judged.provider,
      question: question.public.question,
      source_label: question.public.source_label,
      source_chunk_ids: question.source_chunk_ids,
    };
    cases.push(testCase);
    console.log(
      `[${index}/10] type=${question.type} actual=${judged.actual_type} correct=${correct} understanding=${judged.understanding}`,
      question.public.question.slice(0, 60),
    );
  }
}

const summary = {
  judge_model: JUDGE_MODEL,
  judge_provider: cases[0]?.judge_provider ?? null,
  judge_prompt_version: cases[0]?.judge_prompt_version ?? null,
  total: cases.length,
  type_correct: typeCorrect,
  understanding_required: understanding,
  type_gate: typeCorrect >= 8,
  understanding_gate: understanding >= 8,
  passed: typeCorrect >= 8 && understanding >= 8,
  cases,
};

await mkdir(resolve('data/eval'), { recursive: true });
await writeFile(REPORT_PATH, JSON.stringify(summary, null, 2));
console.log('summary:', {
  total: summary.total,
  type_correct: summary.type_correct,
  understanding_required: summary.understanding_required,
  passed: summary.passed,
  report: REPORT_PATH,
});
db.close();
if (!summary.passed) process.exitCode = 1;
