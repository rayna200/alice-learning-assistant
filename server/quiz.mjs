import { randomUUID } from 'node:crypto';
import {
  createQuizSession,
  getActiveQuizSession,
  getChunksByIds,
  getQuizAttempt,
  getQuizQuestion,
  getQuizSession,
  insertQuizAttempt,
  updateQuizSession,
} from './db.mjs';
import { searchMaterials } from './tools.mjs';
import { mimoGenerateQuiz } from './providers/mimo.mjs';
import { scoreWithDeepSeek } from './providers/deepseek.mjs';

const QUESTION_TYPES = ['concept', 'business', 'tradeoff', 'cost_risk', 'metrics'];

const TYPE_LABELS = {
  concept: '概念理解',
  business: '业务运用',
  tradeoff: '取舍权衡',
  cost_risk: '成本风险',
  metrics: '验证指标',
};

const TYPE_GUIDE = [
  'concept：用自己的话解释/区分概念，不是背定义；必须给一个业务场景里的判断。',
  'business：给一个客户/产品场景，问怎么应用、先做什么、判断依据是什么。',
  'tradeoff：两个方案/两种做法怎么选，收益、代价、什么时候不该用。',
  'cost_risk：成本驱动、失败模式、业务风险、如何缓解。',
  'metrics：怎么定义成功、上线前怎么验收、上线后看什么指标。',
].join('\n');

const FORBIDDEN = /(函数|类名|SQL|表结构|API|SDK|部署|代码|数据库表|接口字段|参数名|写一个脚本)/i;

const NODE_QUERIES = {
  'llm-basics': 'LLM token 上下文窗口 温度 预测',
  prompting: '提示词 角色 目标 约束 示例 输出格式',
  'context-and-rag': 'RAG 检索 上下文 引用 chunk embedding',
  'tool-use': '工具调用 参数 返回 出错',
  'agent-loop': 'Agent 循环 计划 行动 观察 修正',
  memory: '短期记忆 长期记忆 摘要 薄弱点',
  planning: '规划 任务拆解 步骤 重试 换路',
  'multi-agent': '多 Agent 分工 交接 协作',
  'eval-and-guardrails': '评估 护栏 幻觉 越权 成本 延迟',
};

function parseJson(text) {
  const trimmed = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object');
  return JSON.parse(trimmed.slice(start, end + 1));
}

function hasDirectCopy(question, sourceTexts) {
  const window = Math.min(20, question.length);
  if (window < 8) return false;
  for (let index = 0; index <= question.length - window; index += 1) {
    const part = question.slice(index, index + window);
    if (sourceTexts.some((text) => text.includes(part))) return true;
  }
  return false;
}

function typeShapeError(question, type) {
  const metrics = /(验收|指标|过不过|测试问题|上线后.*看|衡量|成功标准|判断.*有没有用|是否值得|值不值得|继续投入)/.test(question);
  const business = /(先做|下一步|怎么落地|推进|优先级|你会建议|你会怎么处理|怎么安排|作为产品负责人|判断依据)/.test(question);
  const concept = /(解释|说明|为什么|判断.*(对|不对|哪里|是否)|区别|理解|哪里不对)/.test(question);
  const tradeoff = /(方案|比较|收益|代价|怎么选|选哪|什么时候不该|A.*B)/.test(question);
  const costRisk = /(成本|风险|失败|缓解|护栏|事故)/.test(question);
  const action = /(你会怎么|怎么设计|怎么判断|怎么处理|怎么安排|先做|下一步|建议|给用户看|能不能给)/.test(question);
  if (type === 'metrics' && !metrics) return 'metrics question must ask acceptance/metrics';
  if (type === 'business' && (!business || metrics)) {
    return 'business question must ask a concrete business action and must not ask acceptance/metrics';
  }
  if (type === 'concept' && (!concept || action)) {
    return 'concept question must only explain/judge, not ask for a design/action';
  }
  if (type === 'tradeoff' && !tradeoff) return 'tradeoff question must compare/choose options';
  if (type === 'cost_risk' && !costRisk) return 'cost_risk question must ask cost/risk/mitigation';
  return null;
}

function sourceLabelFor(chunk) {
  return {
    material_id: chunk.material_id,
    material_title: chunk.material_title,
    chapter: chunk.chapter_title ?? chunk.chapter ?? '',
    section: chunk.section_title ?? chunk.section ?? '',
    page: chunk.page ?? null,
  };
}

function validateSingleQuestion(
  raw,
  index,
  { byId, sourceTexts, allowGeneral = false, quick = false, total },
) {
  if (!QUESTION_TYPES.includes(raw?.type)) throw new Error(`invalid type: ${raw?.type}`);
  const question = String(raw.question ?? '').trim();
  if (question.length < 10 || question.length > 400) throw new Error('question length out of range');
  if (FORBIDDEN.test(question)) throw new Error('question uses programmer perspective');
  const shapeError = typeShapeError(question, raw.type);
  if (shapeError) throw new Error(shapeError);
  if (!allowGeneral && hasDirectCopy(question, sourceTexts)) {
    throw new Error('question copies source text');
  }
  const ids = Array.isArray(raw.source_chunk_ids) ? raw.source_chunk_ids.filter((id) => byId.has(id)) : [];
  let sourceType = 'material';
  if (ids.length === 0) {
    if (allowGeneral) {
      sourceType = 'general';
    } else {
      throw new Error('question has no valid source chunk');
    }
  }
  const answerKey = Array.isArray(raw.answer_key)
    ? raw.answer_key.map((item) => String(item).trim()).filter(Boolean)
    : [];
  if (answerKey.length < 2) throw new Error('answer_key needs at least 2 points');
  const anchors = raw.rubric?.anchors;
  if (!Array.isArray(anchors) || anchors.length < (quick ? 3 : 4)) {
    throw new Error('rubric.anchors missing');
  }
  const businessContext = String(raw.business_context ?? '').trim();
  if (businessContext.length < (quick ? 2 : 5)) throw new Error('business_context missing');
  const rationale = quick
    ? String(raw.understanding_rationale ?? '').trim() || '需要理解内容后作答，不能只靠照抄。'
    : String(raw.understanding_rationale ?? '').trim();
  if (!quick && rationale.length < 5) throw new Error('understanding_rationale missing');
  const source = sourceType === 'material' ? byId.get(ids[0]) : null;
  const id = `qq_${randomUUID()}`;
  return {
    id,
    ordinal: index,
    type: raw.type,
    sourceChunkIds: ids,
    public: {
      id,
      ordinal: index,
      index: index + 1,
      total,
      type: raw.type,
      type_label: TYPE_LABELS[raw.type],
      question,
      business_context: businessContext,
      source_type: sourceType,
      source_label:
        sourceType === 'general'
          ? { material_id: null, material_title: '通识题', chapter: '', section: '', page: null }
          : sourceLabelFor(source),
      difficulty: String(raw.difficulty ?? 'normal'),
    },
    internal: {
      answer_key: answerKey,
      rubric: { anchors, must_mention: raw.rubric?.must_mention ?? answerKey.slice(0, 3) },
      understanding_rationale: rationale,
      cognitive_level: String(raw.cognitive_level ?? 'understand'),
    },
  };
}

function validatePayload(payload, sourceChunks, { kind = 'deep' } = {}) {
  const quick = kind === 'quick';
  const expectedCount = quick ? 3 : 5;
  const allowGeneral = quick && sourceChunks.length === 0;
  if (!Array.isArray(payload?.questions) || payload.questions.length !== expectedCount) {
    throw new Error(`expected exactly ${expectedCount} questions`);
  }
  const byId = new Map(sourceChunks.map((chunk) => [chunk.chunk_id, chunk]));
  const sourceTexts = sourceChunks.map((chunk) => chunk.text);
  const seenTypes = new Set();
  const questions = payload.questions.map((raw, index) => {
    if (seenTypes.has(raw.type)) throw new Error(`duplicate type: ${raw.type}`);
    seenTypes.add(raw.type);
    return validateSingleQuestion(raw, index, {
      byId,
      sourceTexts,
      allowGeneral,
      quick,
      total: expectedCount,
    });
  });
  if (!quick) {
    for (const type of QUESTION_TYPES) {
      if (!seenTypes.has(type)) throw new Error(`missing type: ${type}`);
    }
  }
  return questions;
}

export { validatePayload as validateQuizPayload };

export function validateQuizTopics(payload, sourceChunks) {
  const rawTopics = Array.isArray(payload?.topics) ? payload.topics : [];
  if (rawTopics.length < 3 || rawTopics.length > 5) {
    throw new Error('expected 3-5 topics');
  }
  const byId = new Map(sourceChunks.map((chunk) => [chunk.chunk_id, chunk]));
  const seenTitles = new Set();
  return rawTopics.map((raw) => {
    const title = String(raw?.title ?? '').trim().replace(/\s+/gu, ' ').slice(0, 80);
    if (title.length < 2) throw new Error('topic title missing');
    if (seenTitles.has(title)) throw new Error(`duplicate topic: ${title}`);
    seenTitles.add(title);
    const summary = String(raw?.summary ?? '').trim().replace(/\s+/gu, ' ').slice(0, 160);
    const ids = Array.isArray(raw?.source_chunk_ids)
      ? raw.source_chunk_ids.filter((id) => byId.has(id))
      : [];
    if (ids.length === 0) throw new Error('topic has no valid source chunk');
    const source = byId.get(ids[0]);
    return {
      id: `qt_${randomUUID()}`,
      title,
      summary,
      sourceChunkIds: ids,
      sourceLabel: sourceLabelFor(source),
    };
  });
}

export function detectQuizTopicAction(text, pending) {
  if (!pending?.topics?.length) return null;
  const raw = String(text ?? '').trim();
  if (/^(?:确认|确认出题|开始出题|就这些|好|好的|可以|行|出题)[。！!]*$/u.test(raw)) {
    return { kind: 'confirm' };
  }
  if (/^(?:换一批|换一批考点|换一批吧|重新生成|重新出考点)[。！!]*$/u.test(raw)) {
    return { kind: 'refresh' };
  }
  if (/^(?:取消|算了|不出题了)[。！!]*$/u.test(raw)) {
    return { kind: 'cancel' };
  }
  return null;
}

function buildTopicsPrompt({ nodeId, sourceChunks, profile, goal, previousTopics = [] }) {
  const chunkText = sourceChunks
    .map(
      (chunk) =>
        `[${chunk.chunk_id}] ${chunk.material_title} · ${chunk.chapter_title ?? chunk.chapter ?? ''} · ${
          chunk.section_title ?? chunk.section ?? ''
        }${chunk.page ? `（p.${chunk.page}）` : ''}\n${String(chunk.text ?? '').slice(0, 1400)}`,
    )
    .join('\n\n');
  const previousText = previousTopics.length
    ? `上一批考点（换一批时避免重复）：${previousTopics.join('；')}`
    : '';
  const system = [
    '你是中文 AI 学习搭子的考点整理助手。',
    '只能依据给定材料整理考点，不得引入材料外的事实。',
    '整理 3-5 个核心考点；每个考点包含 title（考点名）和 summary（一句话说明要考什么）。',
    '每个考点必须有 source_chunk_ids，且只能是给定 chunk id。',
    '不要出题，不要写答案、解析或评分标准。',
    previousText,
    '只输出 JSON，不要 Markdown：{"topics":[{"title":"","summary":"","source_chunk_ids":["chunk id"]}]}',
  ]
    .filter(Boolean)
    .join('\n');
  const user = [
    `当前节点：${nodeId}`,
    `学习目标：${goal?.text ?? '未提供'}`,
    `学习者画像：${JSON.stringify(profile ?? {})}`,
    `材料 chunks：\n${chunkText}`,
  ].join('\n\n');
  return { system, user };
}

function fallbackQuizTopics(sourceChunks) {
  const topics = [];
  const seen = new Set();
  const push = (chunk, suffix = '') => {
    const section = String(
      chunk.section_title ??
        chunk.section ??
        chunk.chapter_title ??
        chunk.chapter ??
        chunk.material_title ??
        '核心内容',
    )
      .trim()
      .replace(/\s+/gu, ' ');
    const base =
      section.length > 24 ? `${section.slice(0, 24)}…` : section || '核心内容';
    const title = `${base}${suffix}`.slice(0, 60);
    if (title.length < 2 || seen.has(title)) return;
    seen.add(title);
    topics.push({
      id: `qt_${randomUUID()}`,
      title,
      summary: `理解「${section || chunk.material_title || '材料'}」的关键做法、判断依据与常见误区。`,
      sourceChunkIds: [chunk.chunk_id],
      sourceLabel: sourceLabelFor(chunk),
    });
  };
  for (const chunk of sourceChunks.slice(0, 4)) push(chunk);
  if (topics.length < 3 && sourceChunks[0]) {
    for (const suffix of ['：核心概念', '：业务应用', '：风险与验证']) {
      if (topics.length >= 3) break;
      push(sourceChunks[0], suffix);
    }
  }
  return topics.slice(0, 5);
}

export { fallbackQuizTopics as buildFallbackQuizTopics };

export async function createQuizTopics(db, {
  unit,
  nodeId,
  profile,
  goal = null,
  materialId = null,
  previousTopics = [],
  generateText = null,
  embeddingProvider = null,
  retrievalConfig = null,
  reranker = null,
}) {
  const baseQuery = NODE_QUERIES[nodeId] ?? `${nodeId} 业务 产品 场景`;
  const query = goal?.text ? `${baseQuery} ${goal.text}` : baseQuery;
  const retrieval = await searchMaterials({
    db,
    query,
    nodeId,
    topK: 14,
    provider: embeddingProvider,
    config: retrievalConfig,
    reranker,
  });
  const found = retrieval?.hits ?? [];
  if (found.length === 0) {
    throw new Error('NO_MATERIAL: 知识库里没有可用于出题的材料，请先上传材料');
  }
  const chosenMaterial = materialId ?? found[0].material_id;
  const sourceChunks = found.filter((chunk) => chunk.material_id === chosenMaterial);
  if (sourceChunks.length === 0) {
    throw new Error('NO_MATERIAL: 当前材料没有可用于出题的 chunks');
  }
  let topics = null;
  let source = 'fallback';
  if (typeof generateText === 'function') {
    try {
      const prompt = buildTopicsPrompt({
        nodeId,
        sourceChunks,
        profile,
        goal,
        previousTopics,
      });
      const text = await generateText(prompt);
      const parsed = typeof text === 'string' ? parseJson(text) : text;
      topics = validateQuizTopics(parsed, sourceChunks);
      source = 'llm';
    } catch {
      topics = null;
    }
  }
  if (!topics) topics = fallbackQuizTopics(sourceChunks);
  return { topics, materialId: chosenMaterial, source };
}

function buildPrompt({ nodeId, sourceChunks, profile, kind = 'deep', goal = null, topics = [] }) {
  const quick = kind === 'quick';
  const general = quick && sourceChunks.length === 0;
  const expectedCount = quick ? 3 : 5;
  const chunkLimit = quick ? 5 : sourceChunks.length;
  const chunkChars = quick ? 900 : 1600;
  const chunkText = sourceChunks
    .slice(0, chunkLimit)
    .map(
      (chunk) =>
        `[${chunk.chunk_id}] ${chunk.material_title} · ${chunk.chapter} · ${chunk.section}${
          chunk.page ? `（p.${chunk.page}）` : ''
        }\n${chunk.text.slice(0, chunkChars)}`,
    )
    .join('\n\n');
  const typesRule = quick
    ? '从 concept、business、tradeoff、cost_risk、metrics 中选 3 种不同题型，各出 1 题；不要求覆盖全部 5 种。'
    : '5 道题必须各用一种题型：concept、business、tradeoff、cost_risk、metrics，顺序可以不同。';
  const sourceRule = general
    ? '知识库没有可用材料，本次出通识题；不要声称来自材料，不得编造引用；source_chunk_ids 必须为空数组，source_type 必须是 "general"。'
    : '每题必须有 source_chunk_ids，且只能是给定 chunk id；source_type 写 "material"。';
  const system = [
    '你是中文 AI 学习搭子的出题人，从产品/业务视角出题，不是程序员面试官。',
    general
      ? '本次没有材料可用，只出通识题；不得编造材料引用。'
      : '只能依据给定材料出题；不得引入材料外的事实。',
    typesRule,
    '每题只能有一个主要求；不要把两种题型混在一道题里。',
    '- concept：只要求解释、判断或区分；不要追加“选哪种方案/成本/指标”等第二问。',
    '- business：只要求业务场景里的决策、行动或判断依据；不要问成本/风险/指标。',
    '- tradeoff：只要求比较方案并选择；不要要求解释概念或设计指标。',
    '- cost_risk：只要求成本/风险/缓解；不要要求二选一。',
    '- metrics：只要求验收/指标；不要要求解释概念或比较方案。',
    '生成后逐题自检（必须做）：',
    '- 如果题目主要问验收/指标/过不过/测试问题/是否值得继续投入 → type 必须是 metrics；business 题不得包含这些。',
    '- 如果题目主要问业务行动/先做什么/怎么落地 → type 必须是 business；concept 题不得包含“你会怎么设计/怎么判断能不能给用户看”。',
    '- concept 只解释/判断，不要求设计方案；metrics 不问概念解释/方案比较。',
    general
      ? '题目要考理解、应用、取舍、成本/风险、验证指标，不能靠背定义回答。'
      : '题目要考理解、应用、取舍、成本/风险、验证指标，不能靠背定义或抄原文回答。',
    '禁止：函数、类、SQL、表结构、API、SDK、部署、代码、参数名、接口字段。',
    sourceRule,
    'answer_key 写 2-5 个关键点；rubric.anchors 写 0-5 分锚点；understanding_rationale 说明为什么不能靠抄原文。',
    '只输出 JSON，不要 Markdown。',
  ].join('\n');
  const user = [
    `当前节点：${nodeId}`,
    `学习目标：${goal?.text ?? '未提供'}`,
    `学习者画像：${JSON.stringify(profile ?? {})}`,
    ...(Array.isArray(topics) && topics.length > 0
      ? [`已确认考点（5 道题要围绕这些考点出，5 种题型各 1 道）：\n${topics.map((topic, index) => `${index + 1}. ${topic}`).join('\n')}`]
      : []),
    `题型说明：\n${TYPE_GUIDE}`,
    general ? '材料 chunks：无（通识模式）' : `材料 chunks：\n${chunkText}`,
    '输出 JSON schema：',
    JSON.stringify(
      {
        questions: [
          {
            type: 'concept|business|tradeoff|cost_risk|metrics',
            question: '题面',
            business_context: '业务场景/角色',
            source_type: general ? 'general' : 'material',
            source_chunk_ids: general ? [] : ['chunk id'],
            answer_key: ['关键点'],
            rubric: { anchors: ['0 ...', '1 ...', '2 ...', '3 ...', '4 ...', '5 ...'], must_mention: ['关键点'] },
            cognitive_level: 'understand|apply|analyze|evaluate',
            understanding_rationale: '为什么不能靠抄原文',
          },
        ],
      },
      null,
      2,
    ),
  ].join('\n\n');
  return { system, user, expectedCount };
}

const QUICK_TYPE_SHAPE_HINTS = {
  concept: '用「解释 / 为什么 / 区别 / 怎么理解」提问，只要求解释或判断；不要用“你会怎么 / 建议 / 先做 / 下一步”。',
  business: '必须出现「先做 / 下一步 / 怎么落地 / 你会建议 / 判断依据」之一，只问业务行动或判断；不要问验收、指标、成本或风险。',
  tradeoff: '必须出现「方案 / 比较 / 收益 / 代价 / 怎么选 / 选哪」之一，只问比较和选择；不要要求解释概念或设计指标。',
  cost_risk: '必须出现「成本 / 风险 / 失败 / 缓解 / 护栏」之一，只问成本、失败模式或风险缓解；不要要求二选一。',
  metrics: '必须出现「验收 / 指标 / 成功标准 / 怎么判断有没有用」之一，只问验收或指标；不要要求解释概念或比较方案。',
};

function pickQuickTypes(nodeId = '') {
  const seed =
    [...String(nodeId)].reduce((sum, char) => sum + char.charCodeAt(0), 0) +
    (new Date().getDate() % QUESTION_TYPES.length);
  return [0, 2, 4].map(
    (offset) => QUESTION_TYPES[(seed + offset) % QUESTION_TYPES.length],
  );
}

function buildQuickSinglePrompt({ nodeId, sourceChunks, profile, goal, type, general }) {
  const chunkText = sourceChunks
    .slice(0, 4)
    .map(
      (chunk) =>
        `[${chunk.chunk_id}] ${chunk.material_title} · ${chunk.chapter_title ?? chunk.chapter ?? ''} · ${
          chunk.section_title ?? chunk.section ?? ''
        }${chunk.page ? `（p.${chunk.page}）` : ''}\n${String(chunk.text ?? '').slice(0, 800)}`,
    )
    .join('\n\n');
  const guideLine = TYPE_GUIDE.split('\n').find((line) => line.startsWith(`${type}：`)) ?? '';
  const sourceRule = general
    ? '本次没有材料可用，只出通识题；不要声称来自材料，不得编造引用；source_chunk_ids 必须是空数组。'
    : '只能依据给定材料出题；不得引入材料外的事实；source_chunk_ids 必须是给定 chunk id。';
  const system = [
    '你是中文 AI 学习搭子的出题人，从产品/业务视角出题，不是程序员面试官。',
    `只出 1 道「${TYPE_LABELS[type]}」题，type 必须是 "${type}"。`,
    sourceRule,
    `题型要求：${guideLine}`,
    `自检：${QUICK_TYPE_SHAPE_HINTS[type]}`,
    '题目要考理解/应用/取舍/风险/指标，不能靠背定义或抄原文回答；题面 15-120 字。',
    '禁止：函数、类、SQL、表结构、API、SDK、部署、代码、参数名、接口字段。',
    '只输出 JSON，不要 Markdown：',
    JSON.stringify({
      question: {
        type,
        question: '题面',
        business_context: '业务场景/角色',
        source_type: general ? 'general' : 'material',
        source_chunk_ids: general ? [] : ['chunk id'],
        answer_key: ['关键点1', '关键点2'],
        rubric: { anchors: ['0-1 跑题或答非所问', '2-3 覆盖部分关键点', '4-5 覆盖关键点且推理合理'] },
      },
    }),
  ].join('\n');
  const user = [
    `当前节点：${nodeId}`,
    `学习目标：${goal?.text ?? '未提供'}`,
    `学习者画像：${JSON.stringify(profile ?? {})}`,
    general ? '材料 chunks：无（通识模式）' : `材料 chunks：\n${chunkText}`,
    `请只出 1 道 type="${type}" 的题。`,
  ].join('\n\n');
  return { system, user };
}

async function generateSingleQuickQuestion({
  type,
  index,
  nodeId,
  sourceChunks,
  profile,
  goal,
}) {
  const general = sourceChunks.length === 0;
  const prompt = buildQuickSinglePrompt({ nodeId, sourceChunks, profile, goal, type, general });
  const byId = new Map(sourceChunks.map((chunk) => [chunk.chunk_id, chunk]));
  const sourceTexts = sourceChunks.map((chunk) => chunk.text);
  const model = process.env.MIMO_CHAT_MODEL_FAST || 'mimo-v2.6-flash';
  let lastError = null;
  let lastText = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 300));
    const repair =
      attempt === 0
        ? ''
        : `\n\n上一次输出不合法：${lastError}。请只输出合法 JSON，type 必须是 "${type}"。`;
    try {
      const result = await mimoGenerateQuiz({
        system: prompt.system,
        user: `${prompt.user}${repair}`,
        model,
        maxCompletionTokens: 1000,
        timeoutMs: 25000,
      });
      lastText = result.text;
      const payload = parseJson(result.text);
      const raw = payload?.question ?? payload?.questions?.[0];
      if (!raw || typeof raw !== 'object') throw new Error('no question object');
      const question = validateSingleQuestion(
        { ...raw, type },
        index,
        { byId, sourceTexts, allowGeneral: general, quick: true, total: 3 },
      );
      return { question, model: result.model, usage: result.usage, latency_ms: result.latency_ms };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      console.error('quick quiz question attempt failed', {
        type,
        attempt: attempt + 1,
        error: lastError,
        raw: lastText.slice(0, 300),
      });
    }
  }
  throw new Error(`QUICK_QUIZ_QUESTION_FAILED(${type}): ${lastError}`);
}

async function generateQuickQuestions({ nodeId, sourceChunks, profile, goal }) {
  const types = pickQuickTypes(nodeId);
  const results = await Promise.all(
    types.map((type, index) =>
      generateSingleQuickQuestion({
        type,
        index,
        nodeId,
        sourceChunks,
        profile,
        goal,
      }),
    ),
  );
  return {
    questions: results.map((item) => item.question),
    model: results.map((item) => item.model).filter(Boolean).join(','),
    usage: results.reduce(
      (sum, item) => ({
        prompt_tokens: sum.prompt_tokens + Number(item.usage?.prompt_tokens ?? 0),
        completion_tokens: sum.completion_tokens + Number(item.usage?.completion_tokens ?? 0),
        total_tokens: sum.total_tokens + Number(item.usage?.total_tokens ?? 0),
      }),
      { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    ),
    latency_ms: Math.max(0, ...results.map((item) => item.latency_ms ?? 0)),
  };
}

async function generateWithRepair(args) {
  const { system, user, expectedCount } = buildPrompt(args);
  const quick = args.kind === 'quick';
  const attempts = quick ? 2 : 3;
  const retryDelayMs = quick ? 400 : 900;
  const model = quick ? process.env.MIMO_CHAT_MODEL_FAST || 'mimo-v2.6-flash' : null;
  const maxCompletionTokens = quick ? 2000 : 5000;
  const timeoutMs = quick ? 30000 : 60000;
  let lastError = null;
  let lastText = '';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    const kindNote = quick ? '3 题、3 种不同题型' : '5 题、5 种题型';
    const repair =
      attempt === 0
        ? ''
        : `\n\n上一次输出不合法：${lastError}。上一次输出前 600 字：${lastText.slice(
            0,
            600,
          )}\n请只输出合法 JSON，严格 ${kindNote}。`;
    try {
      const result = await mimoGenerateQuiz({
        system,
        user: `${user}${repair}`,
        model,
        maxCompletionTokens,
        timeoutMs,
      });
      lastText = result.text;
      const payload = parseJson(result.text);
      const questions = validatePayload(payload, args.sourceChunks, { kind: args.kind });
      if (questions.length !== expectedCount) throw new Error(`expected ${expectedCount} questions`);
      return { questions, model: result.model, usage: result.usage, latency_ms: result.latency_ms };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      console.error('quiz generation attempt failed', {
        attempt: attempt + 1,
        error: lastError,
        raw: lastText.slice(0, 500),
      });
    }
  }
  throw new Error(`QUIZ_GENERATION_FAILED: ${lastError}`);
}

export async function createGroundedQuizSession(db, {
  unit,
  nodeId,
  profile,
  materialId = null,
  kind = 'deep',
  goal = null,
  topics = [],
}) {
  const sessionKind = kind === 'quick' ? 'quick' : 'deep';
  const baseQuery = NODE_QUERIES[nodeId] ?? `${nodeId} 业务 产品 场景`;
  const query = sessionKind === 'quick' && goal?.text ? `${baseQuery} ${goal.text}` : baseQuery;
  const retrieval = await searchMaterials({
    db,
    query,
    nodeId,
    topK: sessionKind === 'quick' ? 8 : 14,
  });
  const found = retrieval?.hits ?? [];
  let sourceChunks;
  let chosenMaterial = null;
  if (sessionKind === 'quick') {
    if (materialId) {
      sourceChunks = found.filter((chunk) => chunk.material_id === materialId);
      if (sourceChunks.length === 0) {
        throw new Error('NO_MATERIAL: 当前材料没有可用于出题的 chunks');
      }
      chosenMaterial = materialId;
    } else if (found.length > 0) {
      sourceChunks = found.slice(0, 5);
      chosenMaterial = sourceChunks[0]?.material_id ?? null;
    } else {
      sourceChunks = [];
    }
  } else {
    if (found.length === 0) {
      throw new Error('NO_MATERIAL: 知识库里没有可用于出题的材料，请先上传材料');
    }
    chosenMaterial = materialId ?? found[0].material_id;
    sourceChunks = found.filter((chunk) => chunk.material_id === chosenMaterial);
    if (sourceChunks.length === 0) {
      throw new Error('NO_MATERIAL: 当前材料没有可用于出题的 chunks');
    }
  }
  const generated =
    sessionKind === 'quick'
      ? await generateQuickQuestions({ nodeId, sourceChunks, profile, goal })
      : await generateWithRepair({
          nodeId,
          sourceChunks,
          profile,
          kind: sessionKind,
          goal,
          topics,
        });
  return createQuizSession(db, {
    unitId: unit.id,
    nodeId,
    materialId: chosenMaterial,
    model: generated.model,
    questions: generated.questions,
    kind: sessionKind,
  });
}

export function currentQuestion(session) {
  if (!session) return null;
  return session.questions[session.current_index] ?? null;
}

export function advanceQuizSession(db, sessionId, nextIndex) {
  const session = getQuizSession(db, sessionId);
  if (!session) return null;
  const status = nextIndex >= session.question_count ? 'completed' : 'active';
  return updateQuizSession(db, sessionId, { current_index: nextIndex, status });
}

export async function scoreQuizAnswer(db, { questionId, answer }) {
  const question = getQuizQuestion(db, questionId);
  if (!question) throw new Error('QUESTION_NOT_FOUND');
  const existing = getQuizAttempt(db, questionId);
  if (existing) throw new Error('ALREADY_SCORED');
  const sourceChunks = getChunksByIds(db, question.source_chunk_ids);
  const trimmed = String(answer ?? '').trim();
  if (!trimmed || /^(跳过|skip|skip this)$/i.test(trimmed)) {
    return {
      question,
      source_chunks: sourceChunks,
      draft: {
        score: 0,
        band: 'skipped',
        missingPoints: question.internal.answer_key ?? [],
        feedback: '这题先跳过；下面会继续下一题。',
        model: 'rule:skipped',
        latencyMs: 0,
      },
    };
  }
  const scored = await scoreWithDeepSeek({
    question: question.public.question,
    answer: trimmed,
    sourceChunks,
    answerKey: question.internal.answer_key,
    rubric: question.internal.rubric,
  });
  return {
    question,
    source_chunks: sourceChunks,
    draft: {
      score: scored.score,
      band: scored.band,
      missingPoints: scored.missing_points,
      feedback: scored.feedback,
      model: scored.model,
      latencyMs: scored.latency_ms,
    },
    usage: scored.usage,
  };
}

export function recordQuizAttempt(db, { questionId, userAnswer, draft }) {
  const question = getQuizQuestion(db, questionId);
  if (!question) throw new Error('QUESTION_NOT_FOUND');
  const existing = getQuizAttempt(db, questionId);
  if (existing) return { attempt: existing, question, already_scored: true };
  const missingPoints =
    Array.isArray(draft.missingPoints) && draft.missingPoints.length > 0
      ? draft.missingPoints
      : draft.band === 'skipped'
        ? question.internal.answer_key ?? []
        : [];
  const attempt = insertQuizAttempt(db, {
    questionId,
    userAnswer,
    score: draft.score,
    band: draft.band,
    missingPoints,
    feedback: draft.feedback,
    model: draft.model ?? null,
    latencyMs: draft.latencyMs ?? null,
  });
  return { attempt, question, already_scored: false };
}

export async function scoreQuizQuestion(db, { questionId, answer }) {
  const scored = await scoreQuizAnswer(db, { questionId, answer });
  const recorded = recordQuizAttempt(db, {
    questionId,
    userAnswer: String(answer ?? '').trim(),
    draft: scored.draft,
  });
  return { ...scored, attempt: recorded.attempt };
}

export function skipQuizQuestion(db, { questionId }) {
  const question = getQuizQuestion(db, questionId);
  if (!question) throw new Error('QUESTION_NOT_FOUND');
  if (getQuizAttempt(db, questionId)) throw new Error('ALREADY_SCORED');
  const attempt = insertQuizAttempt(db, {
    questionId,
    userAnswer: '跳过',
    score: 0,
    band: 'skipped',
    missingPoints: question.internal.answer_key ?? [],
    feedback: '这题先跳过。',
    model: 'rule:skipped',
    latencyMs: 0,
  });
  return { attempt, question };
}

function hasMissingSourceChunks(db, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return true;
  const placeholders = ids.map(() => '?').join(',');
  const found = db
    .prepare(`SELECT COUNT(*) AS n FROM chunks WHERE id IN (${placeholders})`)
    .get(...ids).n;
  return found < ids.length;
}

export function quizQuestionIsStale(db, questionId) {
  const question = getQuizQuestion(db, questionId);
  if (!question) return true;
  if (question.public?.source_type === 'general') return false;
  if (!Array.isArray(question.source_chunk_ids) || question.source_chunk_ids.length === 0) {
    return false;
  }
  return hasMissingSourceChunks(db, question.source_chunk_ids);
}

export function quizSessionIsStale(db, session) {
  const materialQuestions = (session.questions ?? []).filter(
    (question) =>
      question.public?.source_type !== 'general' &&
      Array.isArray(question.source_chunk_ids) &&
      question.source_chunk_ids.length > 0,
  );
  if (materialQuestions.length === 0) return false;
  const ids = materialQuestions.flatMap((question) => question.source_chunk_ids);
  return hasMissingSourceChunks(db, ids);
}

export function markQuizSessionStale(db, sessionId) {
  return updateQuizSession(db, sessionId, { status: 'stale' });
}

export function getExistingQuizSession(db, unitId, kind = 'deep') {
  const session = getActiveQuizSession(db, unitId, kind);
  if (!session) return null;
  if (quizSessionIsStale(db, session)) {
    markQuizSessionStale(db, session.id);
    return null;
  }
  return session;
}

export { QUESTION_TYPES, TYPE_LABELS, NODE_QUERIES };
