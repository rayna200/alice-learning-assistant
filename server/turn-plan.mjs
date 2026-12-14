const EXPRESSION_BY_AFFECT = {
  happy: { happy: 0.65, relaxed: 0.2 },
  curious: { surprised: 0.55, sad: 0.12, relaxed: 0.1 },
  concerned: { surprised: 0.45, sad: 0.25, relaxed: 0.05 },
  thinking: { surprised: 0.55, sad: 0.12, relaxed: 0.1 },
  neutral: { neutral: 1 },
};

function normalizeAffect(affect) {
  return EXPRESSION_BY_AFFECT[affect] ? affect : 'neutral';
}

export function buildTurnPlan({
  text,
  speech,
  affect,
  citations = [],
  motion = null,
  expression = null,
}) {
  const normalized = normalizeAffect(affect);
  return {
    version: 1,
    text: String(text ?? ''),
    speech: String(speech ?? text ?? ''),
    affect: normalized,
    expression: expression ? { ...expression } : { ...EXPRESSION_BY_AFFECT[normalized] },
    motion,
    citations: Array.isArray(citations) ? citations : [],
  };
}

export function buildTurnOutcomePlan({ text, speech, citations = [], phaseAffect, quizBand = null }) {
  if (quizBand === 'full') {
    return buildTurnPlan({
      text,
      speech,
      affect: 'happy',
      citations,
      expression: { happy: 0.65, relaxed: 0.2 },
      motion: { name: 'nod', intensity: 1, duration_ms: 900 },
    });
  }
  if (['half', 'off_topic', 'skipped'].includes(quizBand)) {
    return buildTurnPlan({
      text,
      speech,
      affect: 'thinking',
      citations,
      expression: { surprised: 0.55, sad: 0.12, relaxed: 0.1 },
      motion: { name: 'tilt_head', intensity: 1, duration_ms: 900 },
    });
  }
  return buildTurnPlan({
    text,
    speech,
    affect: phaseAffect,
    citations,
  });
}
