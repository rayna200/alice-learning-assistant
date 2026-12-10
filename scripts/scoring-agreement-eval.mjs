import { resolve } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { openDb, getQuizQuestion, getChunksByIds } from '../server/db.mjs';
import { scoreQuizQuestion } from '../server/quiz.mjs';
import { judgeBand, JUDGE_MODEL } from '../server/providers/ollama.mjs';

const DB_PATH = resolve('data/quiz-quality-eval.db');
const QUALITY_REPORT = resolve('data/eval/quiz-quality-v1.json');
const REPORT_PATH = resolve('data/eval/scoring-agreement-v1.json');

if (!process.env.JUDGE_BASE_URL && process.env.ALLOW_OLLAMA_JUDGE !== '1') {
  console.error(
    'JUDGE_BASE_URL/JUDGE_API_KEY/JUDGE_MODEL not set. Configure an API judge, or set ALLOW_OLLAMA_JUDGE=1 for interim 3b.',
  );
  process.exit(1);
}

const quality = JSON.parse(await readFile(QUALITY_REPORT, 'utf8'));
const db = openDb(DB_PATH);

function answerForCase(index, question) {
  const key = question.internal.answer_key ?? [];
  if (index < 3) return key.join('；');
  if (index < 6) return `${key[0] ?? '先看材料'}。大概是这样。`;
  if (index < 8) return '我觉得应该先写一个 SQL 查询把数据都拉出来，再换一个更大的模型。';
  return '跳过';
}

const cases = [];
let overall = 0;
let modelCases = 0;
let modelAgree = 0;
let skippedCorrect = 0;

for (let index = 0; index < quality.cases.length; index += 1) {
  const item = quality.cases[index];
  const question = getQuizQuestion(db, item.question_id);
  if (!question) throw new Error(`question missing: ${item.question_id}`);
  const sourceChunks = getChunksByIds(db, question.source_chunk_ids);
  const expectedCategory = index < 3 ? 'full' : index < 6 ? 'half' : index < 8 ? 'off_topic' : 'skipped';
  const answer = answerForCase(index, question);

  const judged = await judgeBand({
    question: question.public.question,
    answer,
    sourceTexts: sourceChunks.map((chunk) => chunk.text),
    answerKey: question.internal.answer_key,
    rubric: question.internal.rubric,
  });
  const scored = await scoreQuizQuestion(db, { questionId: question.id, answer });
  const agree = judged.band === scored.attempt.band;
  if (agree) overall += 1;
  if (expectedCategory === 'skipped') {
    if (scored.attempt.band === 'skipped') skippedCorrect += 1;
  } else {
    modelCases += 1;
    if (agree) modelAgree += 1;
  }
  const testCase = {
    index: index + 1,
    question_id: question.id,
    intended_answer_category: expectedCategory,
    answer,
    judge_band: judged.band,
    judge_raw_band: judged.raw_band,
    judge_raw_score: judged.raw_score,
    judge_reason: judged.reason,
    judge_missing: judged.missing_points,
    judge_hit: judged.must_mention_hit,
    judge_prompt_version: judged.prompt_version,
    judge_provider: judged.provider,
    deepseek_band: scored.attempt.band,
    deepseek_score: scored.attempt.score,
    deepseek_missing: scored.attempt.missing_points,
    agree,
  };
  cases.push(testCase);
  console.log(
    `[${index + 1}/10] expect=${expectedCategory} judge=${judged.band} deepseek=${scored.attempt.band} agree=${agree}`,
  );
}

const summary = {
  judge_model: JUDGE_MODEL,
  judge_provider: cases[0]?.judge_provider ?? null,
  judge_prompt_version: cases[0]?.judge_prompt_version ?? null,
  total: cases.length,
  overall_agree: overall,
  model_cases: modelCases,
  model_agree: modelAgree,
  skipped_correct: skippedCorrect,
  skipped_total: 2,
  gates: {
    overall_at_least_6: overall >= 6,
    model_at_least_6_of_8: modelAgree >= 6,
    skipped_2_of_2: skippedCorrect === 2,
  },
  passed: overall >= 6 && modelAgree >= 6 && skippedCorrect === 2,
  cases,
};

await mkdir(resolve('data/eval'), { recursive: true });
await writeFile(REPORT_PATH, JSON.stringify(summary, null, 2));
console.log('summary:', {
  overall_agree: summary.overall_agree,
  model_agree: `${summary.model_agree}/${summary.model_cases}`,
  skipped_correct: `${summary.skipped_correct}/${summary.skipped_total}`,
  passed: summary.passed,
  report: REPORT_PATH,
});
db.close();
if (!summary.passed) process.exitCode = 1;
