import { randomUUID } from 'node:crypto';
import {
  getPlanItems,
  getPlanState,
  replacePlannedPlanItems,
  setPlanState,
  today,
  updatePlanItem,
} from './db.mjs';

const PLAN_DAYS = 7;
const ALLOWED_NODE_IDS = new Set([
  'llm-basics',
  'prompting',
  'context-and-rag',
  'tool-use',
  'agent-loop',
  'memory',
  'planning',
  'multi-agent',
  'eval-and-guardrails',
]);

export function addLocalDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function cleanText(value, max = 120) {
  return String(value ?? '').trim().replace(/\s+/gu, ' ').slice(0, max);
}

function normalizeTargetText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s，。,.!?！？"'“”‘’「」：:]/gu, '')
    .trim();
}

function materialLabels(materials = []) {
  const labels = [];
  for (const material of materials) {
    if (typeof material === 'string') {
      const text = cleanText(material, 80);
      if (text) labels.push(text);
      continue;
    }
    const parts = [material?.title, material?.chapter, material?.section]
      .map((part) => cleanText(part, 60))
      .filter(Boolean);
    const uniqueParts = parts.filter((part, index) => parts.indexOf(part) === index);
    if (uniqueParts.length > 0) labels.push(uniqueParts.join(' · '));
  }
  return [...new Set(labels)].slice(0, 6);
}

function buildDates(startDate) {
  return Array.from({ length: PLAN_DAYS }, (_, index) => addLocalDays(startDate, index));
}

function fallbackSchemes({ goalText, dailyMinutes, dates, materials, weakPoints, unitNodeId }) {
  const nodeId = ALLOWED_NODE_IDS.has(unitNodeId) ? unitNodeId : 'context-and-rag';
  const labels = materialLabels(materials);
  const weak = cleanText(weakPoints[0], 40) || '最近的薄弱点';
  const materialA = labels[0] ?? `与「${cleanText(goalText, 40)}」相关的材料`;
  const materialB = labels[1] ?? labels[0] ?? `与「${cleanText(goalText, 40)}」相关的材料`;
  const make = (activity, index) => ({
    date: dates[index],
    node_id: nodeId,
    activity: cleanText(activity, 120),
    target_minutes: dailyMinutes,
  });

  return [
    {
      id: 'A',
      title: '错题补弱',
      summary: '优先补最近的错题和薄弱点，再回到材料核对。',
      items: [
        make(`复习错题：${weak}（写下 3 个关键词）`, 0),
        make(`快速练习 2 题，重点检查：${weak}`, 1),
        make(`用例子复述：${weak}`, 2),
        make(`重做错题，对照答案找缺口`, 3),
        make(`读《${materialA}》对应片段，补上错题依据`, 4),
        make(`再做 2 道同类题，确认是否还会错`, 5),
        make(`本周错题复盘：整理 3 条要点`, 6),
      ],
    },
    {
      id: 'B',
      title: '材料顺序',
      summary: '按材料顺序推进，每次先读一小段再自测。',
      items: [
        make(`读《${materialA}》开头部分，写 3 条笔记`, 0),
        make(`读《${materialA}》关键章节，用自己的话复述`, 1),
        make(`读《${materialB}》重点片段，标出不懂的地方`, 2),
        make(`围绕刚读内容做 2 道快速练习`, 3),
        make(`回看标记的难点，补读对应片段`, 4),
        make(`把本周内容串成 1 张要点清单`, 5),
        make(`自测：不看材料讲清 3 个核心概念`, 6),
      ],
    },
    {
      id: 'C',
      title: '项目练习',
      summary: '围绕目标做小产出和练习，遇到缺口再查材料。',
      items: [
        make(`拆解目标「${cleanText(goalText, 36)}」：列出 3 个要解决的问题`, 0),
        make(`做一个最小例子，写下输入、过程和结果`, 1),
        make(`找 1 个材料片段，解释它如何支撑这个例子`, 2),
        make(`做 2 道快速练习，记录卡点`, 3),
        make(`把卡点补进小项目或笔记里`, 4),
        make(`向别人讲清你的方案，并列出 1 个取舍`, 5),
        make(`复盘本周产出：保留 3 条可复用笔记`, 6),
      ],
    },
  ];
}

function normalizeLlmScheme(raw, { id, title, summary, goalText, dailyMinutes, dates, unitNodeId }) {
  const nodeId = ALLOWED_NODE_IDS.has(unitNodeId) ? unitNodeId : 'context-and-rag';
  const schemeTitle = title;
  const schemeSummary = cleanText(raw?.summary, 120) || summary || goalText;
  const rawItems = Array.isArray(raw?.items) ? raw.items : [];
  if (rawItems.length !== PLAN_DAYS) {
    throw new Error(`scheme ${id} must have ${PLAN_DAYS} items`);
  }
  const items = rawItems.map((rawItem, itemIndex) => {
    const activity = cleanText(rawItem?.activity, 120);
    if (activity.length < 4) throw new Error(`scheme ${id} item ${itemIndex + 1} activity too short`);
    return {
      date: dates[itemIndex],
      node_id: ALLOWED_NODE_IDS.has(rawItem?.node_id) ? rawItem.node_id : nodeId,
      activity,
      target_minutes: dailyMinutes,
    };
  });
  return {
    id,
    title: schemeTitle,
    summary: schemeSummary,
    items,
  };
}

function parseJson(text) {
  const trimmed = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object');
  return JSON.parse(trimmed.slice(start, end + 1));
}

function buildPlanPrompt({
  goalText,
  dailyMinutes,
  dates,
  materials,
  weakPoints,
  unitNodeId,
  schemeTitle,
  schemeSummary,
}) {
  const materialText = materialLabels(materials);
  const system = [
    '你是中文 AI 学习搭子的学习计划助手。',
    `只设计 1 个 7 天学习方案，侧重点是：${schemeTitle}（${schemeSummary}）。`,
    `每天只安排 1 项，target_minutes 必须是 ${dailyMinutes}。`,
    '每项必须包含 date、node_id、activity、target_minutes；activity 要具体、可执行，不超过 120 字。',
    '只输出 JSON，不要 Markdown：{"scheme":{"title":"","summary":"","items":[{"date":"YYYY-MM-DD","node_id":"","activity":"","target_minutes":20}]}}',
  ].join('\n');
  const user = [
    `学习目标：${goalText}`,
    `每天时长：${dailyMinutes} 分钟`,
    `日期（必须按顺序恰好使用这 7 天）：${dates.join('、')}`,
    `当前节点：${unitNodeId}`,
    `可用材料：${JSON.stringify(materialText)}`,
    `最近错题/薄弱点：${JSON.stringify(weakPoints.slice(0, 8))}`,
  ].join('\n');
  return { system, user };
}

export async function generatePlanProposal({
  goal,
  dailyMinutes = 20,
  materials = [],
  weakPoints = [],
  unitNodeId = 'context-and-rag',
  startDate = addLocalDays(today(), 1),
  generateText = null,
}) {
  const goalText = cleanText(goal?.text, 120);
  if (!goalText) {
    const error = new Error('GOAL_REQUIRED');
    error.code = 'GOAL_REQUIRED';
    throw error;
  }
  const minutes = Number.isInteger(dailyMinutes) && dailyMinutes >= 5 && dailyMinutes <= 120 ? dailyMinutes : 20;
  const dates = buildDates(startDate);
  const fallback = fallbackSchemes({
    goalText,
    dailyMinutes: minutes,
    dates,
    materials,
    weakPoints,
    unitNodeId,
  });
  let usedLlm = false;
  let schemes = fallback;
  if (typeof generateText === 'function') {
    const generated = await Promise.all(
      fallback.map(async (baseScheme) => {
        try {
          const prompt = buildPlanPrompt({
            goalText,
            dailyMinutes: minutes,
            dates,
            materials,
            weakPoints,
            unitNodeId,
            schemeTitle: baseScheme.title,
            schemeSummary: baseScheme.summary,
          });
          const text = await generateText(prompt);
          const parsed = typeof text === 'string' ? parseJson(text) : text;
          const rawScheme = parsed?.scheme ?? parsed?.schemes?.[0] ?? parsed;
          usedLlm = true;
          return normalizeLlmScheme(rawScheme, {
            id: baseScheme.id,
            title: baseScheme.title,
            summary: baseScheme.summary,
            goalText,
            dailyMinutes: minutes,
            dates,
            unitNodeId,
          });
        } catch {
          return null;
        }
      }),
    );
    schemes = fallback.map((baseScheme, index) => generated[index] ?? baseScheme);
    if (generated.every((scheme) => scheme === null)) usedLlm = false;
  }
  return {
    id: `pp_${randomUUID()}`,
    created_at: new Date().toISOString(),
    goal_id: goal?.goal_id ?? null,
    goal_text: goalText,
    daily_minutes: minutes,
    start_date: startDate,
    source: usedLlm ? 'llm' : 'fallback',
    schemes,
  };
}

export function findPlanScheme(proposal, schemeId) {
  const wanted = String(schemeId ?? '').trim().toUpperCase();
  return proposal?.schemes?.find((scheme) => scheme.id === wanted) ?? null;
}

export function applyPlanScheme(db, { conversationId, goal, schemeId, todayDate = today() }) {
  const state = getPlanState(db, conversationId);
  const proposal = state.proposal;
  if (!proposal) return { error: 'NO_PROPOSAL' };
  if ((proposal.goal_id ?? null) !== (goal?.goal_id ?? null)) return { error: 'GOAL_CHANGED' };
  const scheme = findPlanScheme(proposal, schemeId);
  if (!scheme) return { error: 'SCHEME_NOT_FOUND' };
  const items = replacePlannedPlanItems(db, {
    goalId: goal?.goal_id ?? null,
    fromDate: todayDate,
    items: scheme.items,
  });
  setPlanState(db, conversationId, { ...state, proposal: null });
  return {
    scheme,
    items,
    plan: getPlanItems(db, { range: 'all', goalId: goal?.goal_id ?? null }),
  };
}

export function detectPlanAction(text, planState = {}) {
  const raw = String(text ?? '').trim();
  const state = planState ?? {};

  if (state.pending_alternatives) {
    const choice = raw.match(/^(?:选|就|用|按|要)?\s*(?:第)?\s*([12一二])(?:\s*个)?[。！!]*$/u);
    if (choice) {
      const value = choice[1] === '一' || choice[1] === '1' ? '1' : '2';
      return { kind: 'confirm_alternative', choice: value };
    }
    if (/^(?:好|好的|可以|行|确认|就这个)[。！!]*$/u.test(raw)) {
      return { kind: 'confirm_alternative', choice: '1' };
    }
    if (/^(?:都?不要|算了|取消|不用了|换一个)[。！!]*$/u.test(raw)) {
      return { kind: 'cancel_alternatives' };
    }
  }

  if (state.proposal) {
    const select =
      raw.match(/^(?:选|就|用|按|确认)?\s*(?:方案\s*)?([ABC])(?:\s*方案)?[。！!]*$/iu) ||
      raw.match(/^方案\s*([ABC])[。！!]*$/iu);
    if (select) return { kind: 'select', schemeId: select[1].toUpperCase() };
    if (/(?:换一批|重新生成|再给.*方案|重排.*方案)/u.test(raw)) {
      return { kind: 'regenerate' };
    }
  }

  const reject = raw.match(/(?:不想做|不想学|不想看|不想要|不做)\s*(.+)$/u);
  if (reject) {
    const target = reject[1]
      .trim()
      .replace(/^[：:\s]+/u, '')
      .replace(/[。！!？?]+$/u, '');
    if (target) return { kind: 'reject', targetText: target };
  }

  if (
    /(?:制定|生成|排|重排|重新排|安排|规划).{0,8}(?:学习)?计划/u.test(raw) ||
    /(?:重新|重)排(?:一下)?计划/u.test(raw) ||
    /(?:按目标|按我的目标).{0,4}计划/u.test(raw)
  ) {
    return { kind: 'generate' };
  }

  if (/(?:看看|看一下|查看).{0,6}计划|学习计划|计划表|今天的计划|本周的计划/u.test(raw)) {
    return { kind: 'view' };
  }
  return null;
}

export function buildPlanAlternatives({ reason, target, defaultNodeId = 'context-and-rag' }) {
  const reasonText = String(reason ?? '');
  const base = cleanText(target?.activity, 70) || '这一项';
  const date = target?.date ?? today();
  const minutes = Number.isInteger(target?.target_minutes) ? target.target_minutes : 20;
  const nodeId = ALLOWED_NODE_IDS.has(target?.node_id) ? target.node_id : defaultNodeId;
  let options;
  if (/难|不会|不懂|跟不上|太深/u.test(reasonText)) {
    options = [
      { activity: `拆小：先看 10 分钟例子，再用 10 分钟复述「${base}」`, target_minutes: minutes },
      { activity: `降低难度：只复习「${base}」的 1 个关键点并写 3 句话`, target_minutes: minutes },
    ];
  } else if (/没时间|忙|来不及|太多|太长/u.test(reasonText)) {
    const short = Math.min(minutes, 10);
    options = [
      { activity: `只做最小任务：花 ${short} 分钟复习「${base}」并写 1 条笔记`, target_minutes: short },
      { activity: `先做 1 道「${base}」快速题，明天再补阅读`, target_minutes: short },
    ];
  } else if (/已经会|会了|学过|太简单|懂了|不需要/u.test(reasonText)) {
    options = [
      { activity: `跳过阅读，直接做 2 道「${base}」检测题`, target_minutes: minutes },
      { activity: `用自己的话讲一遍「${base}」并列出 1 个反例`, target_minutes: minutes },
    ];
  } else {
    options = [
      { activity: `换成同主题练习：围绕「${base}」做 2 道题`, target_minutes: minutes },
      { activity: `换成更短版本：只看「${base}」要点并复述`, target_minutes: minutes },
    ];
  }
  return options.map((option, index) => ({
    id: String(index + 1),
    date,
    node_id: nodeId,
    activity: cleanText(option.activity, 120),
    target_minutes: option.target_minutes,
  }));
}

export function matchPlanItemTarget(db, { goalId = null, targetText }) {
  const wanted = normalizeTargetText(targetText);
  if (!wanted) return null;
  const items = getPlanItems(db, { range: 'all', goalId });
  const match = items.find((item) => {
    const activity = normalizeTargetText(item.activity);
    return activity.includes(wanted) || wanted.includes(activity);
  });
  if (!match) return null;
  return {
    kind: 'plan_item',
    item_id: match.id,
    activity: match.activity,
    date: match.date,
    target_minutes: match.target_minutes,
    node_id: match.node_id,
  };
}

export function matchProposalTarget(proposal, targetText) {
  const wanted = normalizeTargetText(targetText);
  if (!wanted || !proposal?.schemes) return null;
  for (const scheme of proposal.schemes) {
    for (let index = 0; index < (scheme.items ?? []).length; index += 1) {
      const item = scheme.items[index];
      const activity = normalizeTargetText(item.activity);
      if (activity.includes(wanted) || wanted.includes(activity)) {
        return {
          kind: 'proposal',
          activity: item.activity,
          date: item.date,
          target_minutes: item.target_minutes,
          node_id: item.node_id,
          schemes: [{ scheme_id: scheme.id, index }],
        };
      }
    }
  }
  return null;
}

export function applyPlanAlternative(db, { conversationId, choice = '1' }) {
  const state = getPlanState(db, conversationId);
  const pending = state.pending_alternatives;
  if (!pending) return { error: 'NO_PENDING_ALTERNATIVES' };
  const option = pending.options?.find((item) => item.id === choice) ?? pending.options?.[0];
  if (!option) return { error: 'NO_OPTION' };
  const target = pending.target ?? {};
  if (target.kind === 'plan_item' && target.item_id) {
    const item = updatePlanItem(db, target.item_id, {
      activity: option.activity,
      target_minutes: option.target_minutes,
      date: option.date,
      node_id: option.node_id,
    });
    if (!item) return { error: 'ITEM_NOT_FOUND' };
    setPlanState(db, conversationId, { ...state, pending_alternatives: null });
    return { target, option, item };
  }
  if (target.kind === 'proposal' && state.proposal) {
    const proposal = JSON.parse(JSON.stringify(state.proposal));
    let changed = false;
    for (const scheme of proposal.schemes ?? []) {
      for (const item of scheme.items ?? []) {
        if (item.date === target.date && item.activity === target.activity) {
          item.activity = option.activity;
          item.target_minutes = option.target_minutes;
          item.node_id = option.node_id;
          changed = true;
        }
      }
    }
    setPlanState(db, conversationId, {
      ...state,
      proposal: changed ? proposal : state.proposal,
      pending_alternatives: null,
    });
    return { target, option, proposal: changed ? proposal : state.proposal };
  }
  return { error: 'TARGET_NOT_FOUND' };
}

export function clearPendingAlternatives(db, conversationId) {
  const state = getPlanState(db, conversationId);
  setPlanState(db, conversationId, { ...state, pending_alternatives: null });
  return { cancelled: true };
}

export function formatPlanProposal(proposal) {
  const schemes = proposal.schemes
    .map(
      (scheme) =>
        `方案 ${scheme.id}｜${scheme.title}：${scheme.summary}\n${scheme.items
          .map((item, index) => `  ${index + 1}. ${item.date} ${item.activity}（${item.target_minutes} 分钟）`)
          .join('\n')}`,
    )
    .join('\n\n');
  return `我按目标「${proposal.goal_text}」排了 ${proposal.schemes.length} 个方案（每天 ${proposal.daily_minutes} 分钟，共 7 天）：\n\n${schemes}\n\n回复 A / B / C 采用，或说「换一批」。`;
}

export { PLAN_DAYS, ALLOWED_NODE_IDS };
