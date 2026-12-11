const STOP_RULES = [
  'full + >=1 valid citation -> sufficient; stop and answer',
  'partial + main ask covered -> sufficient with declared gap',
  'zero after 2 distinct queries -> no-material answer',
  'duplicate query -> must rephrase or stop',
  'budget/deadline -> finalize with best available',
];

export function buildWorkcard({ unit, phase, routed, userText, stepKind, config }) {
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
