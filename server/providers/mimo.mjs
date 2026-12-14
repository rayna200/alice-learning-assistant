import { affectFor } from '../mock-llm.mjs';
import { personaPrompt } from '../persona.mjs';

const BASE = (process.env.MIMO_BASE_URL || 'https://api.xiaomimimo.com/v1').replace(/\/$/, '');
const KEY = process.env.MIMO_API_KEY;

export function mimoEnabled() {
  return process.env.LLM_MODE === 'mimo' && Boolean(KEY);
}

export async function mimoChat({
  messages,
  model,
  maxCompletionTokens = 400,
  temperature = 0.5,
  timeoutMs = 30000,
  responseFormat = null,
}) {
  if (!KEY) throw new Error('MIMO_API_KEY missing');
  const started = Date.now();
  const payload = {
    model,
    messages,
    max_completion_tokens: maxCompletionTokens,
    temperature,
    thinking: { type: 'disabled' },
  };
  if (responseFormat) payload.response_format = responseFormat;
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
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

export async function mimoChatStream({
  messages,
  model,
  maxCompletionTokens = 400,
  temperature = 0.5,
  onDelta,
}) {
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
      stream: true,
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const message = body?.error?.message ?? body?.message ?? `MiMo HTTP ${res.status}`;
    throw new Error(String(message));
  }
  if (!res.body) throw new Error('MiMo returned no stream body');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let usage = {};
  let modelId = model;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let chunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      modelId = chunk.model ?? modelId;
      const delta = chunk.choices?.[0]?.delta?.content ?? '';
      if (delta) {
        text += delta;
        onDelta?.(delta);
      }
      if (chunk.usage) usage = chunk.usage;
    }
  }

  return {
    text,
    model: modelId,
    usage,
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

function buildMimoMessages({ phase, mode, userText, observations, memory, plan, history, tone = 'normal' }) {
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
    personaPrompt(tone),
    '用中文回答，标准是“12 岁的表弟能听懂”：先给结论，再给一个例子或类比；不要堆砌术语。',
    '只能依据下面给出的材料/联网/记忆/计划来回答。',
    '如果材料为空、联网为空，就说“这份材料里没讲”，并给出下一步建议；不要编造材料内容。',
    '如果覆盖是 partial，只回答材料已经覆盖的部分，并明确说其余部分材料里没有展开。',
    '如果用了联网结果，明确说“这是联网查到的”；如果是通用知识，明确说“这是通用知识，不是材料”。',
    '不要在正文里写 chunk id、URL 或引用列表；界面会单独显示来源。',
    '回答 2-6 句，不要写 Markdown 标题。',
    '第一句尽量短（20 字以内），先给结论，再展开。',
  ].join('\n');

  const user = [
    `阶段: ${phase}`,
    `学习模式: ${mode ?? phase}`,
    `用户: ${userText}`,
    `覆盖: ${coverage}`,
    `材料命中: ${JSON.stringify(materials)}`,
    `联网结果: ${JSON.stringify(web)}`,
    `记忆: ${memorySummary}`,
    `学习计划: ${JSON.stringify(planItems)}`,
  ].join('\n');

  const historyMessages = [];
  for (const turn of history ?? []) {
    if (turn.user_text) historyMessages.push({ role: 'user', content: turn.user_text });
    if (turn.assistant_text) historyMessages.push({ role: 'assistant', content: turn.assistant_text });
  }

  return [
    { role: 'system', content: system },
    ...historyMessages,
    { role: 'user', content: user },
  ];
}

function buildMimoResult({ phase, observations }, result, text) {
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

export async function mimoCompose(args) {
  const messages = buildMimoMessages(args);
  const model = process.env.MIMO_CHAT_MODEL_FAST || 'mimo-v2.6-flash';
  const result = await mimoChat({
    model,
    messages,
    maxCompletionTokens: 400,
    temperature: 0.5,
  });

  const text = result.text.trim();
  if (!text) throw new Error('MiMo returned empty text');
  return buildMimoResult(args, result, text);
}

export async function mimoComposeStream(args) {
  const messages = buildMimoMessages(args);
  const model = process.env.MIMO_CHAT_MODEL_FAST || 'mimo-v2.6-flash';
  const result = await mimoChatStream({
    model,
    messages,
    maxCompletionTokens: 400,
    temperature: 0.5,
    onDelta: args.onDelta,
  });

  const text = result.text.trim();
  if (!text) throw new Error('MiMo returned empty text');
  return buildMimoResult(args, result, text);
}

export async function mimoGeneralCompose({ userText, history = [], tone = 'normal' }) {
  const messages = [
    {
      role: 'system',
      content: [
        personaPrompt(tone),
        '本步骤是一般知识问答：不使用用户材料，不用工具。',
        '用中文直接回答，先给结论，再给一两句解释；总长度 1-4 句。',
        '不要写“通用知识”前缀，界面会统一标注。',
        '不要声称来自材料，不要提 chunk、工具或内部字段。',
        '不确定就直说不知道，不要编造细节。',
      ].join('\n'),
    },
    ...(history ?? []).flatMap((turn) => {
      const result = [];
      if (turn.user_text) result.push({ role: 'user', content: String(turn.user_text).slice(0, 1200) });
      if (turn.assistant_text) {
        result.push({ role: 'assistant', content: String(turn.assistant_text).slice(0, 1200) });
      }
      return result;
    }),
    { role: 'user', content: userText },
  ];
  const model = process.env.MIMO_CHAT_MODEL_FAST || 'mimo-v2.6-flash';
  const result = await mimoChat({
    model,
    messages,
    maxCompletionTokens: 500,
    temperature: 0.4,
  });
  const text = result.text.trim();
  if (!text) throw new Error('MiMo returned empty text');
  return {
    answer: text,
    llm: {
      mode: 'mimo',
      model: result.model,
      usage: result.usage,
      latency_ms: result.latency_ms,
      general: true,
    },
  };
}

export async function mimoGenerateQuiz({
  system,
  user,
  timeoutMs = 60000,
  model = null,
  maxCompletionTokens = 5000,
}) {
  const selectedModel = model || process.env.MIMO_CHAT_MODEL_STRONG || 'mimo-v2.6-pro';
  const result = await mimoChat({
    model: selectedModel,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    maxCompletionTokens,
    temperature: 0.3,
    timeoutMs,
    responseFormat: { type: 'json_object' },
  });
  return {
    text: result.text,
    model: result.model,
    usage: result.usage,
    latency_ms: result.latency_ms,
  };
}

export async function mimoGeneratePlan({
  system,
  user,
  timeoutMs = 30000,
  maxCompletionTokens = 2200,
}) {
  const model = process.env.MIMO_CHAT_MODEL_FAST || 'mimo-v2.6-flash';
  const result = await mimoChat({
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    maxCompletionTokens,
    temperature: 0.4,
    timeoutMs,
    responseFormat: { type: 'json_object' },
  });
  return {
    text: result.text,
    model: result.model,
    usage: result.usage,
    latency_ms: result.latency_ms,
  };
}

export async function mimoGenerateQuizTopics({ system, user, timeoutMs = 30000 }) {
  const model = process.env.MIMO_CHAT_MODEL_FAST || 'mimo-v2.6-flash';
  const result = await mimoChat({
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    maxCompletionTokens: 1200,
    temperature: 0.4,
    timeoutMs,
    responseFormat: { type: 'json_object' },
  });
  return {
    text: result.text,
    model: result.model,
    usage: result.usage,
    latency_ms: result.latency_ms,
  };
}
