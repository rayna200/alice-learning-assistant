import { performance } from 'node:perf_hooks';
import {
  addEvent,
  addMessage,
  addToolCall,
  clearActiveQuestion,
  createTurn,
  finishTurn,
  getActiveQuestion,
  getQuizSession,
  getUnitContext,
  normalizeMode,
  setActiveQuestion,
} from './db.mjs';
import { compose as composeMock, affectFor, preface, route } from './mock-llm.mjs';
import { normalizeTone } from './persona.mjs';
import { buildTurnOutcomePlan } from './turn-plan.mjs';
import {
  GENERAL_FALLBACK_LABEL,
  GENERAL_LABEL,
  STRICT_MATERIAL_MESSAGE,
  ensureGeneralLabel,
  wantsGeneralKnowledge,
} from './general.mjs';
import {
  mimoEnabled,
  mimoCompose,
  mimoComposeStream,
  mimoGeneralCompose,
} from './providers/mimo.mjs';
import {
  ollamaChatEnabled,
  ollamaCompose,
  ollamaGeneralCompose,
} from './providers/ollama-chat.mjs';
import { buildCitations } from './kb/retrieval.mjs';
import { getHarnessConfig, harnessPhaseSupported, harnessStepKind } from './harness/config.mjs';
import { runHarnessTurn } from './harness/loop.mjs';
import { buildWorkcard } from './harness/workcard.mjs';
import { executeTool } from './harness/tools.mjs';
import {
  searchMaterials,
  updatePlan,
} from './tools.mjs';
import {
  currentQuestion,
  getExistingQuizSession,
  markQuizSessionStale,
  quizQuestionIsStale,
} from './quiz.mjs';

const PROGRAM_TOOL_LABELS = {
  generate_quiz: '出题',
  score_quiz_answer: '评分',
  record_quiz_attempt: '记录答题',
  advance_question: '准备下一题',
  recall_memory: '回忆记忆',
  remember: '记住',
  get_plan: '读取计划',
  propose_plan_change: '更新计划',
};

function eventPayload(trace) {
  return {
    steps: trace.steps.length,
    elapsed_ms: trace.elapsed_ms,
    phase: trace.phase,
  };
}

function localTomorrow() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function toActiveQuestion(question, sessionId, mode) {
  return {
    session_id: sessionId,
    question_id: question.id,
    mode,
    index: (question.public.index ?? 1) - 1,
    total: question.public.total ?? 5,
    question: question.public.question,
    type: question.public.type,
    source_label: question.public.source_label,
  };
}

function buildRetrievalQuery(userText, recentTurns) {
  const previous = recentTurns.at(-1);
  if (!previous?.user_text) return userText;
  const followUp = /^(为什么|那|这|它|他|她|继续|还有|然后|所以|具体|举个例子|展开|再说|呢)/u.test(
    userText.trim(),
  );
  return followUp ? `${previous.user_text} ${userText}` : userText;
}

async function composeAnswer(args) {
  const providers = [];
  if (mimoEnabled()) providers.push({ compose: mimoCompose, warning: 'MIMO_FALLBACK' });
  if (ollamaChatEnabled()) providers.push({ compose: ollamaCompose, warning: 'OLLAMA_FALLBACK' });

  if (args.phase === 'explain' || args.phase === 'chat') {
    let lastError = null;
    let lastWarning = null;
    for (const provider of providers) {
      try {
        return await provider.compose(args);
      } catch (error) {
        lastError = error;
        lastWarning = provider.warning;
      }
    }
    if (lastWarning) {
      const fallback = composeMock(args);
      fallback.warnings = [...(fallback.warnings ?? []), lastWarning];
      fallback.llm = {
        mode: 'mock',
        reason: lastError instanceof Error ? lastError.message : String(lastError),
      };
      return fallback;
    }
  }

  const result = composeMock(args);
  result.llm = { mode: 'mock' };
  return result;
}

async function composeGeneral({ userText, history, tone, label, onDelta }) {
  let raw = '';
  let llm = { mode: 'mock' };
  let lastError = null;

  if (mimoEnabled()) {
    try {
      const result = await mimoGeneralCompose({ userText, history, tone });
      raw = result.answer;
      llm = result.llm;
    } catch (error) {
      lastError = error;
    }
  }

  if (!raw && ollamaChatEnabled()) {
    try {
      const result = await ollamaGeneralCompose({ userText, history, tone });
      raw = result.answer;
      llm = result.llm;
    } catch (error) {
      lastError = error;
    }
  }

  if (!raw) {
    raw = '我这边暂时连不上通用知识模型，没法可靠回答；你可以检查一下 MiMo 配置。';
    llm = {
      mode: 'mock',
      reason: lastError instanceof Error ? lastError.message : lastError ? String(lastError) : undefined,
    };
  }

  const answer = ensureGeneralLabel(raw, label);
  if (onDelta) {
    for (const chunk of chunkText(answer)) {
      onDelta(chunk);
      await new Promise((resolve) => setTimeout(resolve, 8));
    }
  }
  return {
    answer,
    speech: answer,
    citations: [],
    affect: 'happy',
    llm,
  };
}

function chunkText(text, size = 18) {
  const chunks = [];
  for (let index = 0; index < text.length; index += size) chunks.push(text.slice(index, index + size));
  return chunks;
}

function chunkForStreaming(text, size = 24) {
  let rest = String(text ?? '');
  const chunks = [];
  while (rest.length > 0) {
    const limit = chunks.length === 0 ? Math.min(16, rest.length) : size;
    const slice = rest.slice(0, limit);
    const boundary = Math.max(
      slice.lastIndexOf('。'),
      slice.lastIndexOf('！'),
      slice.lastIndexOf('？'),
      slice.lastIndexOf('；'),
      slice.lastIndexOf('\n'),
      slice.lastIndexOf('，'),
    );
    const take = boundary >= Math.max(6, limit * 0.4) ? boundary + 1 : limit;
    chunks.push(rest.slice(0, take));
    rest = rest.slice(take);
  }
  return chunks;
}

async function composeAnswerStream(args, onDelta) {
  let emitted = false;
  const emit = (delta) => {
    emitted = true;
    onDelta(delta);
  };
  const providerPhase = args.phase === 'explain' || args.phase === 'chat';
  let fallbackWarning = null;
  let fallbackReason = null;

  if (mimoEnabled() && providerPhase) {
    try {
      return await mimoComposeStream({ ...args, onDelta: emit });
    } catch (error) {
      if (emitted) throw error;
      fallbackWarning = 'MIMO_FALLBACK';
      fallbackReason = error instanceof Error ? error.message : String(error);
    }
  }

  if (ollamaChatEnabled() && providerPhase) {
    try {
      const result = await ollamaCompose(args);
      for (const chunk of chunkText(result.answer)) {
        emit(chunk);
        await new Promise((resolve) => setTimeout(resolve, 12));
      }
      return result;
    } catch (error) {
      if (emitted) throw error;
      fallbackWarning = 'OLLAMA_FALLBACK';
      fallbackReason = error instanceof Error ? error.message : String(error);
    }
  }

  const result = composeMock(args);
  for (const chunk of chunkText(result.answer)) {
    emit(chunk);
    await new Promise((resolve) => setTimeout(resolve, 12));
  }
  if (fallbackWarning) {
    result.warnings = [...(result.warnings ?? []), fallbackWarning];
    result.llm = { mode: 'mock', reason: fallbackReason };
  } else {
    result.llm = { mode: 'mock' };
  }
  return result;
}

export async function runTurn(db, {
  unitId,
  userText,
  mode = 'text',
  embeddingProvider = null,
  retrievalConfig = null,
  reranker = null,
  onDelta,
  onEvent,
}) {
  const started = performance.now();
  const ctx = getUnitContext(db, unitId);
  const { unit, conversation } = ctx;
  const sessionMode = normalizeMode(unit.teaching_mode);
  const activeQuestion = getActiveQuestion(db, unit.id);
  const tone = normalizeTone(ctx.profile.preferences?.tone);
  const strictSetting = Boolean(ctx.profile.preferences?.strict_material);
  const strictMaterial = strictSetting && !wantsGeneralKnowledge(userText);

  const turnId = createTurn(db, { unitId, mode });
  addMessage(db, { turnId, role: 'user', text: userText });
  addEvent(db, { turnId, type: 'turn_start', payload: { userText, mode, sessionMode } });

  const routed = route(userText, { recentTurns: ctx.recentTurns, nodeId: unit.node_id });
  const isGeneral = routed.scope === 'general';
  let phase = routed.phase;
  if (activeQuestion && routed.phase !== 'command' && routed.phase !== 'plan' && !isGeneral) {
    phase = activeQuestion.mode ?? 'quiz';
  } else if (
    ['quiz', 'interview', 'review'].includes(sessionMode) &&
    routed.startAssessment
  ) {
    phase = sessionMode;
  }
  db.prepare('UPDATE turns SET intent = ? WHERE id = ?').run(phase, turnId);
  addEvent(db, { turnId, type: 'route', payload: { ...routed, phase, sessionMode } });

  const pre = preface(phase, userText, {
    scoring: Boolean(activeQuestion),
    mode: sessionMode,
    scope: routed.scope,
    tone,
    strictMaterial,
  });
  addEvent(db, { turnId, type: 'preface', payload: { text: pre } });
  onEvent?.({
    type: 'start',
    turn_id: turnId,
    phase,
    scope: routed.scope,
    preface: pre,
    affect: affectFor(phase),
    mode: sessionMode,
    tone,
  });

  const trace = {
    phase,
    preface: pre,
    steps: [],
    events: [{ type: 'route', ...routed }],
    elapsed_ms: 0,
  };

  const harnessConfig = getHarnessConfig();
  const observations = {};
  const harnessEligible = harnessPhaseSupported(phase) && !activeQuestion && !isGeneral;
  let harnessComposed = null;

  if (harnessEligible && harnessConfig.mode !== 'off') {
    const stepKind = harnessStepKind(phase, routed, userText);
    if (harnessConfig.mode === 'dry_run') {
      const workcard = buildWorkcard({
        unit,
        phase,
        routed,
        userText,
        stepKind,
        config: harnessConfig,
        ctx,
      });
      addEvent(db, { turnId, type: 'workcard', payload: workcard });
      trace.events.push({ type: 'workcard', step_kind: stepKind, tools: workcard.allowed_tools });
    } else if (harnessConfig.mode === 'on') {
      try {
        harnessComposed = await runHarnessTurn({
          db,
          turnId,
          unit,
          conversation,
          ctx,
          userText,
          phase,
          routed,
          sessionMode,
          embeddingProvider,
          retrievalConfig,
          reranker,
          trace,
          config: harnessConfig,
          tone,
          strictMaterial,
          retrievalQuery: buildRetrievalQuery(userText, ctx.recentTurns),
          retrievalTopK: phase === 'check' ? 4 : harnessConfig.searchTopK,
          onEvent,
        });
        observations.retrieval = harnessComposed.retrieval;
        observations.coverage = harnessComposed.retrieval?.coverage ?? 'zero';
        observations.materials = harnessComposed.materials ?? [];
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        addEvent(db, { turnId, type: 'harness_fallback', payload: { message } });
        trace.events.push({ type: 'harness_fallback', message });
        harnessComposed = null;
      }
    }
  }

  let stepNo = harnessComposed?.harness?.tool_calls ?? 0;

  async function callTool(name, args, fn, options = {}) {
    stepNo += 1;
    const toolStart = performance.now();
    if (name !== 'remember') {
      onEvent?.({
        type: 'progress',
        stage: 'tool',
        tool: name,
        label: PROGRAM_TOOL_LABELS[name] ?? name,
      });
    }
    try {
      const result = await fn();
      const recorded = options.traceResult ? options.traceResult(result) : result;
      const latency = Math.round(performance.now() - toolStart);
      addToolCall(db, {
        turnId,
        stepNo,
        tool: name,
        args,
        result: recorded,
        status: 'ok',
        latencyMs: latency,
      });
      addEvent(db, { turnId, type: 'tool_call', payload: { tool: name, args, status: 'ok', latency_ms: latency } });
      trace.steps.push({ step: stepNo, tool: name, args, status: 'ok', latency_ms: latency, result: recorded });
      trace.events.push({ type: 'tool_call', tool: name, status: 'ok', latency_ms: latency });
      return result;
    } catch (error) {
      const latency = Math.round(performance.now() - toolStart);
      const message = error instanceof Error ? error.message : String(error);
      addToolCall(db, {
        turnId,
        stepNo,
        tool: name,
        args,
        result: { error: message },
        status: 'error',
        latencyMs: latency,
        errorCode: 'TOOL_ERROR',
      });
      addEvent(db, { turnId, type: 'tool_call', payload: { tool: name, status: 'error', error: message } });
      trace.steps.push({ step: stepNo, tool: name, args, status: 'error', latency_ms: latency, error: message });
      trace.events.push({ type: 'tool_call', tool: name, status: 'error', latency_ms: latency });
      return null;
    }
  }

  async function callProgram(name, args, options = {}) {
    return callTool(
      name,
      args,
      async () => {
        const result = await executeTool({
          name,
          args,
          context: {
            programInvocation: true,
            db,
            unit,
            conversation,
            ctx,
            config: harnessConfig,
          },
        });
        if (!result.ok) throw new Error(result.message);
        return result.result;
      },
      options,
    );
  }

  if (!harnessComposed) {
  if (phase === 'plan') {
    observations.plan = await callProgram('get_plan', { range: 'today' });
    if (observations.plan) observations.plan = { items: observations.plan };
  } else if (phase === 'command') {
    const action = /停止|别说了/.test(userText)
      ? 'stop'
      : /重复|再说一遍/.test(userText)
        ? 'repeat'
        : 'skip';
    observations.command = { action, activeQuestion };
    if (action === 'repeat') {
      observations.activeQuestion = activeQuestion;
    } else if (action === 'stop') {
      if (activeQuestion) clearActiveQuestion(db, unitId);
      observations.activeQuestion = null;
    } else if (action === 'skip') {
      if (activeQuestion?.session_id && activeQuestion?.question_id) {
        const skipped = await callProgram(
          'record_quiz_attempt',
          {
            question_id: activeQuestion.question_id,
            user_answer: '跳过',
            score: 0,
            band: 'skipped',
            missing_points: [],
            feedback: '这题先跳过。',
            model: 'rule:skipped',
            latency_ms: 0,
          },
          {
            traceResult: (result) => ({
              question_id: result.question.id,
              band: result.attempt.band,
              score: result.attempt.score,
              missing_points: result.attempt.missing_points,
            }),
          },
        );
        if (skipped) {
          clearActiveQuestion(db, unitId);
          const session = getQuizSession(db, activeQuestion.session_id);
          const nextIndex = (session?.current_index ?? activeQuestion.index) + 1;
          const updated = await callProgram('advance_question', {
            session_id: activeQuestion.session_id,
            next_index: nextIndex,
          });
          const next = currentQuestion(updated);
          if (next) {
            const active = toActiveQuestion(next, activeQuestion.session_id, sessionMode);
            setActiveQuestion(db, unitId, active);
            observations.quizNext = next.public;
            observations.quizPublic = next.public;
            observations.question = { ...next.public, mode: sessionMode };
            observations.activeQuestion = active;
          } else {
            observations.quizComplete = true;
            observations.activeQuestion = null;
          }
        } else {
          observations.activeQuestion = activeQuestion;
        }
      } else {
        if (activeQuestion) clearActiveQuestion(db, unitId);
        observations.activeQuestion = null;
      }
    }
  } else if (
    ['quiz', 'interview', 'review'].includes(phase) &&
    (activeQuestion || routed.startAssessment) &&
    !(sessionMode === 'explain' && phase === 'review' && !activeQuestion)
  ) {
    if (sessionMode === 'explain') {
      observations.quizError = '请先在右侧切到「测验」模式，我再按你的材料出 5 道题。';
    } else if (
      activeQuestion?.session_id &&
      activeQuestion?.question_id &&
      quizQuestionIsStale(db, activeQuestion.question_id)
    ) {
      markQuizSessionStale(db, activeQuestion.session_id);
      clearActiveQuestion(db, unitId);
      observations.quizError = '这道题的来源材料已更新，旧题作废；再发一次“考考我”会按新材料重新出题。';
    } else if (activeQuestion?.session_id && activeQuestion?.question_id) {
      const scored = await callProgram(
        'score_quiz_answer',
        { question_id: activeQuestion.question_id, answer: userText },
        {
          traceResult: (result) => ({
            question_id: result.question.id,
            band: result.draft.band,
            score: result.draft.score,
            missing_points: result.draft.missingPoints,
          }),
        },
      );
      if (!scored) {
        observations.quizError = '评分暂不可用（DeepSeek/网络），这题保留，稍后可以重答。';
        observations.activeQuestion = activeQuestion;
      } else {
        const recorded = await callProgram(
          'record_quiz_attempt',
          {
            question_id: activeQuestion.question_id,
            user_answer: userText,
            score: scored.draft.score,
            band: scored.draft.band,
            missing_points: scored.draft.missingPoints,
            feedback: scored.draft.feedback,
            model: scored.draft.model,
            latency_ms: scored.draft.latencyMs,
          },
          {
            traceResult: (result) => ({
              question_id: result.question.id,
              band: result.attempt.band,
              score: result.attempt.score,
              missing_points: result.attempt.missing_points,
            }),
          },
        );
        if (!recorded) {
          observations.quizError = '评分已算出，但记录 attempt 失败；这题保留，稍后重试。';
          observations.activeQuestion = activeQuestion;
        } else {
        clearActiveQuestion(db, unitId);
        observations.quizAttempt = recorded.attempt;
        observations.quizPublic = scored.question.public;
        observations.activeQuestion = null;
        observations.quizSourceChunks = scored.source_chunks;

        const session = getQuizSession(db, activeQuestion.session_id);
        const nextIndex = (session?.current_index ?? activeQuestion.index) + 1;
        const updated = await callProgram('advance_question', {
          session_id: activeQuestion.session_id,
          next_index: nextIndex,
        });
        const next = currentQuestion(updated);
        if (next) {
          const active = toActiveQuestion(next, activeQuestion.session_id, sessionMode);
          setActiveQuestion(db, unitId, active);
          observations.quizNext = next.public;
          observations.activeQuestion = active;
        } else {
          observations.quizComplete = true;
        }

        if (recorded.attempt.band === 'half' || recorded.attempt.band === 'off_topic') {
          observations.quizMaterials = scored.source_chunks.map((chunk) => ({
            material_id: chunk.material_id,
            material_title: chunk.material_title,
            chapter: chunk.chapter_title,
            section: chunk.section_title,
            page: chunk.page,
            text: chunk.text,
          }));
          const weak = recorded.attempt.missing_points.length
            ? recorded.attempt.missing_points
            : [scored.question.public.question.slice(0, 16)];
          const change = {
            action: 'add',
            date: localTomorrow(),
            node_id: unit.node_id,
            activity: `复习：${scored.question.public.type_label ?? '错题'}（${recorded.attempt.score}/5）`,
            target_minutes: 10,
          };
          const proposal = await callProgram('propose_plan_change', { change });
          observations.planChange = proposal ? { ...proposal, change } : null;

          const note = `用户在「${scored.question.public.question}」上得分 ${recorded.attempt.score}/5（${recorded.attempt.band}）；缺：${weak.join('、')}。`;
          const remembered = await callProgram('remember', { note, weak_points: weak });
          if (remembered) {
            ctx.memory.unit = { summary: note, weak_points: weak };
          }
        }
      }
      }
    } else {
      if (activeQuestion) clearActiveQuestion(db, unitId);
      let session = getExistingQuizSession(db, unit.id);
      if (!session) {
        session = await callProgram(
          'generate_quiz',
          { node_id: unit.node_id },
          {
            traceResult: (result) => ({
              session_id: result.id,
              question_count: result.question_count,
              current_index: result.current_index,
            }),
          },
        );
      }
      if (!session) {
        observations.quizError =
          '出题失败：知识库里没有可出题材料，或 MiMo 不可用。请先上传材料/检查 LLM_MODE。';
      } else {
        const question = currentQuestion(session);
        if (question) {
          const active = toActiveQuestion(question, session.id, sessionMode);
          setActiveQuestion(db, unitId, active);
          observations.quizPublic = question.public;
          observations.activeQuestion = active;
        } else {
          observations.quizComplete = true;
        }
      }
    }
  } else if (phase === 'review') {
    observations.memory = await callProgram('recall_memory', { scope: 'unit' });
  } else if (
    !isGeneral &&
    routed.needsKnowledge &&
    ['explain', 'check', 'chat'].includes(phase)
  ) {
    const topK = phase === 'check' ? 4 : 6;
    const query = buildRetrievalQuery(userText, ctx.recentTurns);
    const retrieval = await callTool(
      'search_materials',
      { query, node_id: null, top_k: topK },
      () => searchMaterials({
        db,
        query,
        nodeId: null,
        topK,
        provider: embeddingProvider,
        config: retrievalConfig,
        reranker,
      }),
    );
    observations.retrieval = retrieval;
    observations.coverage = retrieval?.coverage ?? 'zero';
    observations.materials = retrieval && retrieval.coverage !== 'zero' ? (retrieval.hits ?? []) : [];
  }
  }

  let composed;
  let streamed = false;
  if (harnessComposed) {
    composed = harnessComposed;
  } else if (isGeneral) {
    observations.activeQuestion = activeQuestion ?? null;
    if (strictMaterial) {
      composed = {
        answer: STRICT_MATERIAL_MESSAGE,
        speech: STRICT_MATERIAL_MESSAGE,
        citations: [],
        warnings: ['STRICT_MATERIAL'],
        llm: { mode: 'rule' },
      };
    } else {
      composed = await composeGeneral({
        userText,
        history: ctx.recentTurns,
        tone,
        label: GENERAL_LABEL,
        onDelta,
      });
      streamed = Boolean(onDelta);
    }
  } else if (
    observations.retrieval?.coverage === 'zero' &&
    ['explain', 'chat'].includes(phase)
  ) {
    if (strictMaterial) {
      composed = {
        answer: STRICT_MATERIAL_MESSAGE,
        speech: STRICT_MATERIAL_MESSAGE,
        citations: [],
        warnings: ['STRICT_MATERIAL'],
        llm: { mode: 'rule' },
      };
    } else {
      composed = await composeGeneral({
        userText,
        history: ctx.recentTurns,
        tone,
        label: GENERAL_FALLBACK_LABEL,
        onDelta,
      });
      composed.warnings = [...(composed.warnings ?? []), 'GENERAL_FALLBACK'];
      streamed = Boolean(onDelta);
    }
  } else {
    const composeArgs = {
      phase,
      mode: sessionMode,
      userText,
      observations,
      activeQuestion: observations.activeQuestion ?? null,
      memory: { ...ctx.memory, recall: observations.memory ?? null },
      plan: ctx.plan,
      history: ctx.recentTurns,
      citations: [],
      tone,
    };
    composed = onDelta
      ? await composeAnswerStream(composeArgs, onDelta)
      : await composeAnswer(composeArgs);
    streamed = Boolean(onDelta);
  }
  if (!harnessComposed && observations.retrieval?.warnings?.length) {
    composed.warnings = [
      ...new Set([...(composed.warnings ?? []), ...observations.retrieval.warnings]),
    ];
  }
  if (
    !harnessComposed &&
    !isGeneral &&
    observations.retrieval &&
    ['explain', 'chat'].includes(phase) &&
    observations.retrieval.coverage !== 'zero'
  ) {
    if (composed.source_hits?.length) {
      composed.citations = buildCitations(composed.source_hits, { max: 3 });
    } else {
      composed.citations = observations.retrieval.citations ?? [];
    }
  }
  if (onDelta && !streamed && composed.answer) {
    for (const chunk of chunkForStreaming(composed.answer)) {
      onDelta(chunk);
      await new Promise((resolve) => setTimeout(resolve, 8));
    }
  }
  trace.llm = composed.llm;
  addEvent(db, { turnId, type: 'llm_compose', payload: composed.llm ?? { mode: 'mock' } });

  addMessage(db, {
    turnId,
    role: 'assistant',
    text: composed.answer,
    speechText: composed.speech,
    citations: composed.citations,
  });
  addEvent(db, { turnId, type: 'compose', payload: { phase, citations: composed.citations.length } });

  if (['explain', 'chat'].includes(phase) && observations.materials?.length > 0) {
    const first = observations.materials[0];
    const note = `用户问了「${userText}」；材料命中《${first.material_title}》${first.chapter} · ${first.section}。`;
    const remembered = await callProgram('remember', {
      note,
      weak_points: ctx.profile.weak_points,
    });
    if (remembered) {
      ctx.memory.unit = { summary: note, weak_points: ctx.profile.weak_points };
    }
  }

  const elapsed = Math.round(performance.now() - started);
  trace.elapsed_ms = elapsed;
  addEvent(db, { turnId, type: 'turn_done', payload: eventPayload(trace) });
  finishTurn(db, turnId, turnId);

  let agentAction = 'chat';
  let agentScore = null;
  let agentPassed = null;
  let agentBand = null;
  let agentRawScore = null;
  let agentMaxScore = null;
  let questionType = null;
  let questionSource = null;

  if (harnessComposed) {
    const kind = harnessComposed.harness?.step_kind;
    agentAction = kind === 'check' ? 'check' : kind === 'chat' ? 'chat' : 'teach';
  } else if (observations.quizError) {
    agentAction = 'error';
  } else if (observations.quizAttempt) {
    agentBand = observations.quizAttempt.band;
    agentRawScore = observations.quizAttempt.score;
    agentMaxScore = 5;
    agentScore = observations.quizAttempt.score / 5;
    agentPassed = observations.quizAttempt.band === 'full';
    agentAction =
      observations.quizAttempt.band === 'full'
        ? observations.quizNext
          ? 'feedback_and_next'
          : 'feedback'
        : observations.quizAttempt.band === 'skipped'
          ? observations.quizNext
            ? 'skipped_and_next'
            : 'skipped'
          : 'reteach';
    questionType = observations.quizPublic?.type ?? null;
    questionSource = observations.quizPublic?.source_label ?? null;
  } else if (observations.quizPublic) {
    agentAction = 'ask';
    questionType = observations.quizPublic.type ?? null;
    questionSource = observations.quizPublic.source_label ?? null;
  } else if (observations.command) {
    agentAction = `command:${observations.command.action}`;
  } else if (observations.score) {
    agentScore = observations.score.score;
    agentPassed = observations.score.passed;
    agentMaxScore = 1;
    agentAction = observations.score.passed
      ? observations.question
        ? 'feedback_and_next'
        : 'feedback'
      : 'reteach';
    questionType = observations.question?.type ?? null;
    questionSource = observations.question?.source_label ?? null;
  } else if (observations.question) {
    agentAction = 'ask';
    questionType = observations.question.type ?? null;
    questionSource = observations.question.source_label ?? null;
  } else if (observations.quizComplete) {
    agentAction = 'complete';
  } else if (routed.scope === 'general') {
    agentAction = 'answer_general';
  } else if (phase === 'explain') {
    agentAction = 'teach';
  } else if (phase === 'plan') {
    agentAction = 'plan';
  }

  const pendingPlanChange = observations.planChange
    ? { id: observations.planChange.request_id, change: observations.planChange.change }
    : null;
  const quizBand = observations.quizAttempt?.band ?? null;
  const turnPlan = buildTurnOutcomePlan({
    text: composed.answer,
    speech: composed.speech,
    citations: composed.citations,
    phaseAffect: affectFor(phase),
    quizBand,
  });

  return {
    turn_id: turnId,
    phase,
    scope: routed.scope,
    mode: sessionMode,
    preface: pre,
    answer: composed.answer,
    speech: composed.speech,
    affect: affectFor(phase),
    citations: composed.citations,
    turn_plan: turnPlan,
    warnings: composed.warnings ?? [],
    llm: composed.llm ?? { mode: 'mock' },
    command: composed.command ?? null,
    agent: {
      action: agentAction,
      score: agentScore,
      passed: agentPassed,
      band: agentBand,
      raw_score: agentRawScore,
      max_score: agentMaxScore,
      question_type: questionType,
      source_label: questionSource,
    },
    active_question: observations.activeQuestion ?? null,
    pending_plan_change: pendingPlanChange,
    harness: harnessComposed?.harness ?? null,
    retrieval: observations.retrieval
      ? {
          coverage: observations.retrieval.coverage,
          calibrated: observations.retrieval.calibrated,
          warnings: observations.retrieval.warnings,
          meta: observations.retrieval.meta,
        }
      : null,
    trace,
    memory: {
      unit: ctx.memory.unit,
      conversation: ctx.memory.conversation,
      profile: ctx.memory.profile,
    },
    plan: observations.plan?.items ?? ctx.plan,
    budget: { max_steps: 3, steps: trace.steps.length, elapsed_ms: elapsed },
  };
}

export { updatePlan };
