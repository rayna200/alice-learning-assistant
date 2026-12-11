function intValue(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getHarnessConfig(env = process.env) {
  const mode = ['off', 'dry_run', 'on'].includes(env.HARNESS_MODE) ? env.HARNESS_MODE : 'off';
  return {
    mode,
    model: env.HARNESS_MODEL || env.MIMO_CHAT_MODEL_FAST || 'mimo-v2.6-flash',
    apiKey: env.MIMO_API_KEY || '',
    baseUrl: (env.MIMO_BASE_URL || 'https://api.xiaomimimo.com/v1').replace(/\/+$/u, ''),
    maxToolCalls: intValue(env.HARNESS_MAX_TOOL_CALLS, 3),
    maxModelRounds: intValue(env.HARNESS_MAX_MODEL_ROUNDS, 3),
    searchTimeoutMs: intValue(env.HARNESS_SEARCH_TIMEOUT_MS, 8000),
    readTimeoutMs: intValue(env.HARNESS_READ_TIMEOUT_MS, 3000),
    turnDeadlineMs: intValue(env.HARNESS_TURN_DEADLINE_MS, 25000),
    modelTimeoutMs: intValue(env.HARNESS_MODEL_TIMEOUT_MS, 30000),
    maxResultChars: intValue(env.HARNESS_MAX_RESULT_CHARS, 12000),
    searchTopK: intValue(env.HARNESS_SEARCH_TOP_K, 6),
    readMaxChars: intValue(env.HARNESS_READ_MAX_CHARS, 4000),
  };
}

export function harnessPhaseSupported(phase) {
  return phase === 'explain' || phase === 'check' || phase === 'chat';
}

export function harnessStepKind(phase, routed, userText = '') {
  if (phase === 'check') return 'check';
  if (phase === 'explain' || routed?.needsKnowledge) return 'teach';
  if (
    phase === 'chat' &&
    /(材料|资料|笔记|课件|章节|那一节|这一节|讲一下|展开|细节|RAG|检索|知识库)/iu.test(userText)
  ) {
    return 'teach';
  }
  return 'chat';
}
