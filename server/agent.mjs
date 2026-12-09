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
import {
  getPlan,
  recall,
  remember,
  searchMaterials,
  searchWeb,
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

async function composeAnswer(args) {
  if (mimoEnabled() && (args.phase === 'explain' || args.phase === 'chat')) {
    try {
      return await mimoCompose(args);
    } catch (error) {
      const fallback = composeMock(args);
      fallback.warnings = [...(fallback.warnings ?? []), 'MIMO_FALLBACK'];
      fallback.llm = {
        mode: 'mock',
        reason: error instanceof Error ? error.message : String(error),
      };
      return fallback;
    }
  }
  const result = composeMock(args);
  result.llm = { mode: 'mock' };
  return result;
}

export async function runTurn(db, { unitId, userText, mode = 'text' }) {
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

  function callTool(name, args, fn) {
    stepNo += 1;
    const toolStart = performance.now();
    try {
      const result = fn();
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
    observations.plan = callTool('get_plan', { range: 'today' }, () => getPlan({ db, range: 'today' }));
    if (observations.plan) observations.plan = { items: observations.plan };
  } else if (phase === 'review') {
    observations.memory = callTool(
      'recall',
      { scope: 'unit' },
      () => recall({ db, unit, conversation, scope: 'unit' }),
    );
  } else if (phase === 'quiz') {
    observations.quiz = callTool('start_quiz', { node_id: unit.node_id }, () => startQuiz({ nodeId: unit.node_id }));
  } else if (phase === 'explain') {
    observations.materials = callTool(
      'search_materials',
      { query: userText, node_id: unit.node_id, top_k: 6 },
      () => searchMaterials({ query: userText, nodeId: unit.node_id, topK: 6 }),
    );
    if (!observations.materials || observations.materials.length === 0) {
      observations.web = callTool(
        'search_web',
        { query: userText, lang: 'zh' },
        () => searchWeb({ query: userText }),
      );
    }
  } else if (phase === 'check') {
    observations.materials = callTool(
      'search_materials',
      { query: userText, node_id: unit.node_id, top_k: 4 },
      () => searchMaterials({ query: userText, nodeId: unit.node_id, topK: 4 }),
    );
  }

  const composed = await composeAnswer({
    phase,
    userText,
    observations,
    memory: { ...ctx.memory, recall: observations.memory ?? null },
    plan: ctx.plan,
    citations: [],
  });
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

  if (phase === 'explain' && observations.materials?.length > 0) {
    const first = observations.materials[0];
    const note = `用户问了「${userText}」；材料命中《${first.material_title}》${first.chapter} · ${first.section}。`;
    const remembered = callTool(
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
