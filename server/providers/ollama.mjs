const OLLAMA_BASE = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const OLLAMA_MODEL = process.env.OLLAMA_JUDGE_MODEL || 'qwen2.5:3b';

const API_BASE = (process.env.JUDGE_BASE_URL || '').replace(/\/+$/, '');
const API_KEY = process.env.JUDGE_API_KEY || '';
const API_MODEL = process.env.JUDGE_MODEL || '';
const USE_API = Boolean(API_BASE && API_KEY && API_MODEL);

const JUDGE_MODEL = USE_API ? API_MODEL : OLLAMA_MODEL;
const JUDGE_PROVIDER = USE_API ? 'openai-compatible' : 'ollama';
const JUDGE_PROMPT_VERSION = 'v2';

const TYPES = ['concept', 'business', 'tradeoff', 'cost_risk', 'metrics'];

function parseJson(text) {
  const trimmed = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('judge returned no JSON');
  return JSON.parse(trimmed.slice(start, end + 1));
}

function normalizeBand(value, answer) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (['full', 'half', 'off_topic', 'skipped'].includes(raw)) return raw;
  if (raw.includes('full') || raw.includes('全对')) return 'full';
  if (raw.includes('half') || raw.includes('一半')) return 'half';
  if (raw.includes('off') || raw.includes('跑题')) return 'off_topic';
  if (raw.includes('skip') || raw.includes('跳过')) return 'skipped';
  const number = Number.parseFloat(raw.replace(/[^\d.]/g, ''));
  if (Number.isFinite(number)) {
    const text = String(answer ?? '').trim();
    if (!text || /^(跳过|skip)/i.test(text)) return 'skipped';
    if (number >= 4) return 'full';
    if (number >= 2) return 'half';
    return 'off_topic';
  }
  return null;
}

async function apiChatJson({ system, user, timeoutMs }) {
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  const payload = {
    model: API_MODEL,
    messages,
    temperature: 0,
    max_tokens: 1500,
    enable_thinking: false,
    response_format: { type: 'json_object' },
  };
  const endpoint = API_BASE.endsWith('/chat/completions')
    ? API_BASE
    : `${API_BASE}/chat/completions`;
  const call = (body) =>
    fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  let res = await call(payload);
  if (!res.ok && [400, 404, 422].includes(res.status)) {
    const fallback = { ...payload };
    delete fallback.response_format;
    res = await call(fallback);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`judge API HTTP ${res.status}: ${detail.slice(0, 300)}`);
  }
  const data = await res.json();
  const message = data?.choices?.[0]?.message;
  return parseJson(message?.content ?? message?.reasoning_content ?? '');
}

async function ollamaChatJson({ system, user, timeoutMs, retry }) {
  const body = {
    model: OLLAMA_MODEL,
    stream: false,
    format: 'json',
    options: { temperature: 0, num_predict: 900 },
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
  let lastError;
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt += 1) {
    try {
      const res = await fetch(`${OLLAMA_BASE}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Ollama judge HTTP ${res.status}: ${detail.slice(0, 200)}`);
      }
      const data = await res.json();
      return parseJson(data?.message?.content);
    } catch (error) {
      lastError = error;
      if (attempt === 0 && retry) {
        body.messages.push({
          role: 'user',
          content: '上一次输出不是合法 JSON。只输出一个 JSON 对象，不要解释。',
        });
      }
    }
  }
  throw lastError;
}

async function judgeChatJson({ system, user, timeoutMs = 120000, retry = true }) {
  if (USE_API) {
    let lastError;
    for (let attempt = 0; attempt < (retry ? 2 : 1); attempt += 1) {
      try {
        return await apiChatJson({
          system,
          user:
            attempt === 0
              ? user
              : `${user}\n\n上一次输出不是合法 JSON。只输出一个 JSON 对象，不要解释。`,
          timeoutMs,
        });
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }
  return ollamaChatJson({ system, user, timeoutMs, retry });
}

export async function judgeQuestion({ question, sourceTexts }) {
  const system = [
    '你是独立的出题质量评委。只判断题目本身，不评价答案，不补充材料外知识。',
    '第一步：用一句话写出题目的“主要求”（学习者必须交付什么）。第二步：按主要求分类，不要按表面出现的词分类。',
    '类型定义：',
    '- concept：解释/判断/区分概念或说法；主要交付是理解与解释（业务例子只是支撑）。',
    '- business：给业务/客户场景，问先做什么、怎么落地、判断依据；主要交付是业务决策/行动。',
    '- tradeoff：给两个/多个方案，问收益/代价/怎么选/什么时候不该选；主要交付是比较与选择。',
    '- cost_risk：问成本驱动、失败模式、业务风险、缓解；主要交付是成本/风险分析（即使包含缓解动作）。',
    '- metrics：问验收、成功指标、上线前后看什么；主要交付是度量/验证方案。',
    '决策顺序（按主要求，不按出现的词）：metrics > cost_risk > tradeoff > business > concept。',
    '理解判定：如果题目可以靠抄原文或背定义回答，understanding=false；必须应用、比较、判断、设计或结合业务场景推理，才是 true。',
    '只输出 JSON：{"main_ask":"...","actual_type":"...","understanding":true,"rationale":"..."}',
  ].join('\n');
  const user = [
    `题目：${question}`,
    `来源材料：\n${sourceTexts.slice(0, 4).map((text) => text.slice(0, 900)).join('\n---\n')}`,
    '参考边界例子（只用于校准分类，不是要你按关键词匹配）：',
    '- “判断‘RAG 让模型更聪明’对不对，并说什么业务场景价值不在更聪明” → main_ask=解释/判断说法 → concept',
    '- “制度问答，用户口语化提问但必须命中条款编号；先做哪种检索方案” → main_ask=业务场景里先做什么 → business',
    '- “chunk 切大 vs 切小，收益/代价，什么情况下不该继续调 chunk” → main_ask=比较方案并选择 → tradeoff',
    '- “客服 1 秒首字 vs 多塞材料；分析成本/风险并给缓解” → main_ask=成本/风险分析 → cost_risk',
    '- “上线前怎么验收、上线后看哪三个指标” → main_ask=验收/指标方案 → metrics',
    '请输出 main_ask、actual_type、understanding、rationale。',
  ].join('\n\n');
  const result = await judgeChatJson({ system, user });
  const actualType = TYPES.includes(result.actual_type) ? result.actual_type : null;
  return {
    main_ask: String(result.main_ask ?? ''),
    actual_type: actualType,
    understanding: result.understanding === true,
    rationale: String(result.rationale ?? ''),
    model: JUDGE_MODEL,
    provider: JUDGE_PROVIDER,
    prompt_version: JUDGE_PROMPT_VERSION,
  };
}

export async function judgeBand({ question, answer, sourceTexts, answerKey, rubric }) {
  const system = [
    '你是独立的评分裁判。只按题面、来源材料、answer_key 和 anchors 判断回答的 band。',
    '第一步：检查 answer_key / must_mention 的关键点覆盖，列出 must_mention_hit 和 missing_points。',
    '第二步：按覆盖和推理质量定 band，不要因为回答很长、术语很多或和 answer_key 措辞不同而改变。',
    'band 规则：',
    '- skipped：空白、明确“跳过”或超时；不调用评分模型。',
    '- off_topic：答非所问、只讲代码实现、只喊口号、答别的概念；或没有任何关键点且方向错误。',
    '- half：回答了问题，但缺少至少一个 must_mention 关键点；或方向正确但缺行动/理由。',
    '- full：覆盖全部或绝大多数 must_mention 关键点，结论正确，推理合理。任何 must_mention 缺失都不能 full。',
    '只输出 JSON：{"must_mention_hit":["..."],"missing_points":["..."],"band":"full|half|off_topic|skipped","reason":"..."}',
    'band 必须是 full/half/off_topic/skipped 四个词之一，不要只给分数。',
  ].join('\n');
  const user = [
    `题面：${question}`,
    `回答：${answer || '（空白）'}`,
    `来源材料：\n${sourceTexts.slice(0, 4).map((text) => text.slice(0, 1200)).join('\n---\n')}`,
    `answer_key：${JSON.stringify(answerKey)}`,
    `anchors：${JSON.stringify(rubric?.anchors ?? [])}`,
    '请先列覆盖，再定 band；reason 一句话。',
  ].join('\n\n');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await judgeChatJson({
      system,
      user:
        attempt === 0
          ? user
          : `${user}\n\n上一次 band 不合法。只输出 band=full/half/off_topic/skipped，不要只给分数。`,
      retry: false,
    });
    const band = normalizeBand(result.band ?? result.score, answer);
    if (!band) continue;
    return {
      band,
      raw_band: result.band ?? null,
      raw_score: result.score ?? null,
      must_mention_hit: Array.isArray(result.must_mention_hit)
        ? result.must_mention_hit.map(String)
        : [],
      missing_points: Array.isArray(result.missing_points)
        ? result.missing_points.map(String)
        : [],
      reason: String(result.reason ?? ''),
      model: JUDGE_MODEL,
      provider: JUDGE_PROVIDER,
      prompt_version: JUDGE_PROMPT_VERSION,
    };
  }
  throw new Error('judge returned invalid band twice');
}

export { JUDGE_MODEL, JUDGE_PROVIDER, JUDGE_PROMPT_VERSION, TYPES };
