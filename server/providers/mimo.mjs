import { affectFor } from '../mock-llm.mjs';

const BASE = (process.env.MIMO_BASE_URL || 'https://api.xiaomimimo.com/v1').replace(/\/$/, '');
const KEY = process.env.MIMO_API_KEY;

export function mimoEnabled() {
  return process.env.LLM_MODE === 'mimo' && Boolean(KEY);
}

export async function mimoChat({ messages, model, maxCompletionTokens = 400, temperature = 0.5 }) {
  if (!KEY) throw new Error('MIMO_API_KEY missing');
  const started = Date.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
    },
    body: JSON.stringify({
      model,
      messages,
      max_completion_tokens: maxCompletionTokens,
      temperature,
      thinking: { type: 'disabled' },
    }),
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const message = body?.error?.message ?? body?.message ?? `MiMo HTTP ${res.status}`;
    throw new Error(String(message));
  }
  return {
    text: body?.choices?.[0]?.message?.content ?? '',
    model: body?.model ?? model,
    usage: body?.usage ?? {},
    latency_ms: Date.now() - started,
  };
}

function citationsFrom(observations) {
  const materials = (observations.materials ?? []).slice(0, 3).map((hit) => ({
    material_id: hit.material_id,
    material_title: hit.material_title,
    chapter: hit.chapter,
    section: hit.section,
    page: hit.page,
    quote: String(hit.text ?? '').slice(0, 80),
  }));
  const web = (observations.web ?? []).slice(0, 2).map((item) => ({
    kind: 'web',
    title: item.title,
    url: item.url,
    source_tier: item.source_tier,
    fetched_at: item.fetched_at,
  }));
  return [...materials, ...web];
}

export async function mimoCompose({ phase, userText, observations, memory, plan }) {
  const materials = (observations.materials ?? []).slice(0, 3).map((hit) => ({
    title: hit.material_title,
    chapter: hit.chapter,
    section: hit.section,
    text: hit.text,
  }));
  const web = (observations.web ?? []).slice(0, 2).map((item) => ({
    title: item.title,
    url: item.url,
    snippet: item.snippet,
  }));
  const memorySummary =
    memory.recall?.summary ??
    memory.unit?.summary ??
    memory.conversation?.summary ??
    memory.profile?.summary ??
    '';
  const planItems = (observations.plan?.items ?? plan ?? []).slice(0, 5).map((item) => ({
    date: item.date,
    activity: item.activity,
    minutes: item.target_minutes,
    status: item.status,
  }));

  const coverage = observations.retrieval?.coverage ?? 'unknown';
  const system = [
    '你是爱丽丝，一位二次元风格的中文 AI 学习搭子。',
    '用中文回答，标准是“12 岁的表弟能听懂”：先给结论，再给一个例子或类比；不要堆砌术语。',
    '只能依据下面给出的材料/联网/记忆/计划来回答。',
    '如果材料为空、联网为空，就说“这份材料里没讲”，并给出下一步建议；不要编造材料内容。',
    '如果覆盖是 partial，只回答材料已经覆盖的部分，并明确说其余部分材料里没有展开。',
    '如果用了联网结果，明确说“这是联网查到的”；如果是通用知识，明确说“这是通用知识，不是材料”。',
    '不要在正文里写 chunk id、URL 或引用列表；界面会单独显示来源。',
    '回答 2-6 句，不要写 Markdown 标题。',
  ].join('\n');

  const user = [
    `阶段: ${phase}`,
    `用户: ${userText}`,
    `覆盖: ${coverage}`,
    `材料命中: ${JSON.stringify(materials)}`,
    `联网结果: ${JSON.stringify(web)}`,
    `记忆: ${memorySummary}`,
    `学习计划: ${JSON.stringify(planItems)}`,
  ].join('\n');

  const model = process.env.MIMO_CHAT_MODEL_FAST || 'mimo-v2.6-flash';
  const result = await mimoChat({
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    maxCompletionTokens: 400,
    temperature: 0.5,
  });

  const text = result.text.trim();
  if (!text) throw new Error('MiMo returned empty text');

  return {
    answer: text,
    speech: text,
    citations: citationsFrom(observations),
    affect: affectFor(phase),
    llm: {
      mode: 'mimo',
      model: result.model,
      usage: result.usage,
      latency_ms: result.latency_ms,
    },
  };
}
