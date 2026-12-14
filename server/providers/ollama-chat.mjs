import { affectFor } from '../mock-llm.mjs';
import { personaPrompt } from '../persona.mjs';

const HOST = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '');
const MODEL = process.env.OLLAMA_CHAT_MODEL || '';

export function ollamaChatEnabled() {
  return Boolean(MODEL);
}

export async function ollamaCompose({ phase, userText, observations, memory, plan, tone = 'normal' }) {
  if (!MODEL) throw new Error('OLLAMA_CHAT_MODEL missing');
  const coverage = observations.retrieval?.coverage ?? 'unknown';
  const materials = (observations.materials ?? []).slice(0, 3).map((hit) => ({
    title: hit.material_title,
    chapter: hit.chapter,
    section: hit.section,
    text: String(hit.text ?? '').slice(0, 1000),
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

  const system = [
    personaPrompt(tone),
    '用中文回答，标准是“12 岁的表弟能听懂”：先给结论，再解释；不要堆砌术语。',
    '只能依据下面给出的材料/记忆/计划来回答。',
    '如果材料为空，就说“这份材料里没讲”，并给出下一步建议；不要编造材料内容。',
    '如果覆盖是 partial，只回答材料已经覆盖的部分，并明确说其余部分材料里没有展开。',
    '不要在正文里写 chunk id、URL 或引用列表；界面会单独显示来源。',
    '回答 2-5 句，不要写 Markdown 标题，不要复述整段材料。',
  ].join('\n');
  const user = [
    `阶段: ${phase}`,
    `用户: ${userText}`,
    `覆盖: ${coverage}`,
    `材料命中: ${JSON.stringify(materials)}`,
    `记忆: ${memorySummary}`,
    `学习计划: ${JSON.stringify(planItems)}`,
  ].join('\n');

  const started = Date.now();
  const response = await fetch(`${HOST}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      stream: false,
      keep_alive: '30m',
      options: { temperature: 0.3, num_predict: 180, top_p: 0.9 },
    }),
    signal: AbortSignal.timeout(60000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.error ?? `OLLAMA_HTTP_${response.status}`);
  }
  const text = String(body?.message?.content ?? '').trim();
  if (!text) throw new Error('OLLAMA_EMPTY');

  return {
    answer: text,
    speech: text,
    citations: [],
    affect: affectFor(phase),
    llm: {
      mode: 'ollama',
      model: body?.model ?? MODEL,
      usage: {
        prompt_tokens: body?.prompt_eval_count,
        completion_tokens: body?.eval_count,
        total_tokens: (body?.prompt_eval_count ?? 0) + (body?.eval_count ?? 0),
      },
      latency_ms: Date.now() - started,
    },
  };
}

export async function ollamaGeneralCompose({ userText, history = [], tone = 'normal' }) {
  if (!MODEL) throw new Error('OLLAMA_CHAT_MODEL missing');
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
  const started = Date.now();
  const response = await fetch(`${HOST}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      messages,
      stream: false,
      keep_alive: '30m',
      options: { temperature: 0.4, num_predict: 220, top_p: 0.9 },
    }),
    signal: AbortSignal.timeout(60000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.error ?? `OLLAMA_HTTP_${response.status}`);
  }
  const text = String(body?.message?.content ?? '').trim();
  if (!text) throw new Error('OLLAMA_EMPTY');
  return {
    answer: text,
    llm: {
      mode: 'ollama',
      model: body?.model ?? MODEL,
      usage: {
        prompt_tokens: body?.prompt_eval_count,
        completion_tokens: body?.eval_count,
        total_tokens: (body?.prompt_eval_count ?? 0) + (body?.eval_count ?? 0),
      },
      latency_ms: Date.now() - started,
      general: true,
    },
  };
}
