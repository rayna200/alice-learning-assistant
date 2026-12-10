import { performance } from 'node:perf_hooks';
import {
  addEvent,
  addMessage,
  addToolCall,
  createTurn,
  finishTurn,
  getUnitContext,
} from './db.mjs';
import { compose as composeMock, affectFor, preface, route } from './mock-llm.mjs';
import { mimoEnabled, mimoCompose } from './providers/mimo.mjs';
import { ollamaChatEnabled, ollamaCompose } from './providers/ollama-chat.mjs';
import { buildCitations } from './kb/retrieval.mjs';
import {
  getPlan,
  recall,
  remember,
  searchMaterials,
  startQuiz,
  updatePlan,
} from './tools.mjs';

function eventPayload(trace) {
  return {
    steps: trace.steps.length,
    elapsed_ms: trace.elapsed_ms,
    phase: trace.phase,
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

export async function runTurn(db, {
  unitId,
  userText,
  mode = 'text',
  embeddingProvider = null,
  retrievalConfig = null,
  reranker = null,
}) {
  const started = performance.now();
  const ctx = getUnitContext(db, unitId);
  const { unit, conversation } = ctx;

  const turnId = createTurn(db, { unitId, mode });
  addMessage(db, { turnId, role: 'user', text: userText });
  addEvent(db, { turnId, type: 'turn_start', payload: { userText, mode } });

  const routed = route(userText);
  const phase = routed.phase;
  db.prepare('UPDATE turns SET intent = ? WHERE id = ?').run(phase, turnId);
  if (['explain', 'check', 'quiz', 'review', 'plan'].includes(phase)) {
    db.prepare('UPDATE learning_units SET teaching_mode = ? WHERE id = ?').run(phase, unit.id);
  }
  addEvent(db, { turnId, type: 'route', payload: routed });

  const pre = preface(phase, userText);
  addEvent(db, { turnId, type: 'preface', payload: { text: pre } });

  const trace = {
    phase,
    preface: pre,
    steps: [],
    events: [{ type: 'route', ...routed }],
    elapsed_ms: 0,
  };

  const observations = {};
  let stepNo = 0;

  async function callTool(name, args, fn) {
    stepNo += 1;
    const toolStart = performance.now();
    try {
      const result = await fn();
      const latency = Math.round(performance.now() - toolStart);
      addToolCall(db, {
        turnId,
        stepNo,
        tool: name,
        args,
        result,
        status: 'ok',
        latencyMs: latency,
      });
      addEvent(db, { turnId, type: 'tool_call', payload: { tool: name, args, status: 'ok', latency_ms: latency } });
      trace.steps.push({ step: stepNo, tool: name, args, status: 'ok', latency_ms: latency, result });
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

  if (phase === 'plan') {
    observations.plan = await callTool('get_plan', { range: 'today' }, () => getPlan({ db, range: 'today' }));
    if (observations.plan) observations.plan = { items: observations.plan };
  } else if (phase === 'review') {
    observations.memory = await callTool(
      'recall',
      { scope: 'unit' },
      () => recall({ db, unit, conversation, scope: 'unit' }),
    );
  } else if (phase === 'quiz') {
    observations.quiz = await callTool(
      'start_quiz',
      { node_id: unit.node_id },
      () => startQuiz({ nodeId: unit.node_id }),
    );
  } else if (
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

  const composed = await composeAnswer({
    phase,
    userText,
    observations,
    memory: { ...ctx.memory, recall: observations.memory ?? null },
    plan: ctx.plan,
    citations: [],
  });
  if (observations.retrieval?.warnings?.length) {
    composed.warnings = [
      ...new Set([...(composed.warnings ?? []), ...observations.retrieval.warnings]),
    ];
  }
  if (observations.retrieval && ['explain', 'chat'].includes(phase)) {
    const coverage = observations.retrieval.coverage;
    if (coverage === 'zero') {
      composed.answer = '这份资料里没讲这个点，我也不想编。要不要换一个材料或节点，或者让我用通用知识做个简短回答？';
      composed.speech = '这份资料里没讲，我不想编；要不要换材料或节点？';
      composed.citations = [];
    } else if (composed.source_hits?.length) {
      composed.citations = buildCitations(composed.source_hits, { max: 3 });
    } else {
      composed.citations = observations.retrieval.citations ?? [];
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
    const remembered = await callTool(
      'remember',
      { scope: 'unit', note },
      () => remember({ db, unit, conversation, note, weakPoints: ctx.profile.weak_points }),
    );
    if (remembered) {
      ctx.memory.unit = { summary: note, weak_points: ctx.profile.weak_points };
    }
  }

  const elapsed = Math.round(performance.now() - started);
  trace.elapsed_ms = elapsed;
  addEvent(db, { turnId, type: 'turn_done', payload: eventPayload(trace) });
  finishTurn(db, turnId, turnId);

  return {
    turn_id: turnId,
    phase,
    preface: pre,
    answer: composed.answer,
    speech: composed.speech,
    affect: affectFor(phase),
    citations: composed.citations,
    warnings: composed.warnings ?? [],
    llm: composed.llm ?? { mode: 'mock' },
    command: composed.command ?? null,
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
