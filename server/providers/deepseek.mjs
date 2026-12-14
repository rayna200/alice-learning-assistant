const BASE = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '');
const KEY = process.env.DEEPSEEK_API_KEY;
const MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-flash';

const BANDS = new Set(['full', 'half', 'off_topic', 'skipped']);

function extractJson(text) {
  const trimmed = String(text ?? '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('score JSON missing');
  return JSON.parse(trimmed.slice(start, end + 1));
}

function normalizeResult(raw, model, latencyMs, usage) {
  const band = BANDS.has(raw.band) ? raw.band : null;
  if (!band) throw new Error(`invalid band: ${raw.band}`);
  const score = Math.max(0, Math.min(5, Number(raw.score)));
  if (!Number.isFinite(score)) throw new Error('invalid score');
  return {
    score,
    band,
    missing_points: Array.isArray(raw.missing_points)
      ? raw.missing_points.map(String).slice(0, 8)
      : [],
    feedback: typeof raw.feedback === 'string' ? raw.feedback.trim() : '',
    confidence: typeof raw.confidence === 'number' ? raw.confidence : null,
    model,
    latency_ms: latencyMs,
    usage,
  };
}

export function deepseekEnabled() {
  return Boolean(KEY && MODEL);
}

export async function scoreWithDeepSeek({
  question,
  answer,
  sourceChunks,
  answerKey,
  rubric,
  timeoutMs = 8000,
}) {
  if (!deepseekEnabled()) throw new Error('SCORE_UNAVAILABLE: DEEPSEEK_API_KEY/DEEPSEEK_MODEL missing');

  const sources = sourceChunks
    .slice(0, 4)
    .map((chunk, index) => `[${index + 1}] ${chunk.text.slice(0, 1400)}`)
    .join('\n\n');
  const system = [
    '你是独立评分员，只按给定的 answer_key 和评分锚点评分。',
    '你不参与出题；有来源材料时以材料为准，没有来源材料时按 answer_key 和评分锚点评分。',
    '不要因为回答很长或术语很多就给高分。',
    '必须区分：全对、对一半、跑题、跳过。',
    '只输出 JSON，不要 Markdown。',
    'JSON schema: {"score":0-5,"band":"full|half|off_topic|skipped","missing_points":["..."],"feedback":"中文反馈","confidence":0-1}',
  ].join('\n');
  const user = [
    `题面：${question}`,
    `用户回答：${answer}`,
    `来源材料：\n${sources || '（本题为通识题，无来源材料）'}`,
    `answer_key：${JSON.stringify(answerKey)}`,
    `评分锚点：${JSON.stringify(rubric?.anchors ?? [])}`,
    '判断要求：',
    '- full：覆盖主要关键点，推理合理；score 4-5',
    '- half：覆盖部分关键点或明显遗漏；score 2-3',
    '- off_topic：答了别的概念/只讲实现细节/与题目无关；score 0-1',
    '- skipped：空白或明确跳过；score 0',
    'missing_points 只列没答到的关键点；feedback 用业务语言，先结论后缺什么。',
  ].join('\n\n');

  const started = Date.now();
  let res;
  try {
    res = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${KEY}`,
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        max_tokens: 800,
        temperature: 0,
        thinking: { type: 'disabled' },
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`SCORE_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const message = body?.error?.message ?? body?.message ?? `DeepSeek HTTP ${res.status}`;
    throw new Error(`SCORE_UNAVAILABLE: ${message}`);
  }
  const message = body?.choices?.[0]?.message;
  const content = message?.content?.trim() || message?.reasoning_content?.trim() || '';
  let parsed;
  try {
    parsed = extractJson(content);
  } catch {
    throw new Error('SCORE_UNAVAILABLE: scorer returned no JSON');
  }
  try {
    return normalizeResult(parsed, body?.model ?? MODEL, Date.now() - started, body?.usage ?? null);
  } catch (error) {
    throw new Error(`SCORE_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export { MODEL as DEEPSEEK_MODEL };
