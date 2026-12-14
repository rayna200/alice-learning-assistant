const STOP_RULES = [
  'full + >=1 valid citation -> sufficient; stop and answer',
  'partial + main ask covered -> sufficient with declared gap',
  'zero after 2 distinct queries -> no-material answer',
  'duplicate query -> must rephrase or stop',
  'budget/deadline -> finalize with best available',
];

function truncate(value, max = 500) {
  const text = String(value ?? '').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function summarizePlan(plan) {
  return (plan ?? []).slice(0, 6).map((item) => ({
    date: item.date,
    activity: item.activity,
    target_minutes: item.target_minutes,
    status: item.status,
    node_id: item.node_id,
  }));
}

function summarizeMemory(memory) {
  const scopes = ['unit', 'conversation', 'profile'];
  const summary = {};
  const weakPoints = new Set();
  for (const scope of scopes) {
    const row = memory?.[scope];
    summary[scope] = row?.summary ? truncate(row.summary, 400) : null;
    for (const point of row?.weak_points ?? []) weakPoints.add(String(point));
  }
  return { ...summary, weak_points: [...weakPoints].slice(0, 8) };
}

function summarizeQuiz(unit) {
  const scoreSummary = parseJson(unit.score_summary_json, {});
  return {
    score_summary: scoreSummary,
  };
}

export function buildWorkcard({ unit, phase, routed, userText, stepKind, config, ctx }) {
  const kind = stepKind ?? 'teach';
  const allowedTools = kind === 'chat' ? [] : ['search_materials', 'read_section'];
  return {
    workcard_version: '1',
    unit: {
      id: unit.id,
      node_id: unit.node_id,
      mode: unit.teaching_mode,
      target_minutes: unit.target_minutes,
    },
    step: {
      kind,
      goal:
        kind === 'check'
          ? 'compare_user_explanation_with_material'
          : kind === 'chat'
            ? 'reply_to_user'
            : 'answer_user_question',
      question: userText,
      question_no: null,
    },
    context_snapshot: {
      goal: ctx?.goal ?? null,
      plan: summarizePlan(ctx?.plan),
      memory: summarizeMemory(ctx?.memory),
      quiz: summarizeQuiz(unit),
    },
    scope: {
      node_scope: unit.node_id,
      collection_ids: [],
      material_ids: [],
      prefer_material: true,
      allow_web: false,
    },
    allowed_tools: allowedTools,
    budget: {
      max_tool_calls: config.maxToolCalls,
      max_model_rounds: config.maxModelRounds,
      search_timeout_ms: config.searchTimeoutMs,
      read_timeout_ms: config.readTimeoutMs,
      turn_deadline_ms: config.turnDeadlineMs,
      max_rephrase: 2,
    },
    stop_rules: STOP_RULES,
    output_schema: {
      answer: 'string',
      used_chunk_ids: ['chk_...'],
      coverage_ack: 'full|partial|zero',
      refused: false,
    },
    routing: {
      phase,
      needs_knowledge: Boolean(routed?.needsKnowledge),
      reason: routed?.reason ?? null,
    },
  };
}
