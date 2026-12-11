import { performance } from 'node:perf_hooks';
import { addEvent, addToolCall } from '../db.mjs';
import { compose as composeMock } from '../mock-llm.mjs';
import { buildWorkcard } from './workcard.mjs';
import { harnessChat, harnessModelAvailable } from './llm.mjs';
import { harnessStepKind } from './config.mjs';
import {
  citationsForUsedIds,
  compactReadResult,
  compactSearchResult,
  executeRead,
  executeSearch,
  fallbackCitations,
  modelTools,
  toolCallKey,
  toolErrorMessage,
  updateContextFromRead,
  updateContextFromSearch,
  validateToolCall,
} from './tools.mjs';

const FINAL_JSON_INSTRUCTION = [
  '只输出一个 JSON 对象，不要 Markdown，不要解释。',
  '格式：{"answer":"给用户看的中文回答","used_chunk_ids":["chk_..."],"coverage_ack":"full|partial|zero","refused":false}',
  'used_chunk_ids 只能来自本回合工具返回的 chunk_id；没有用材料就填空数组。',
  'answer 里不要写 chunk_id、URL、工具 JSON 或内部字段。',
].join('\n');

function addUsage(target, usage) {
  if (!usage) return;
  target.prompt_tokens += Number(usage.prompt_tokens ?? 0);
  target.completion_tokens += Number(usage.completion_tokens ?? 0);
  target.total_tokens += Number(usage.total_tokens ?? 0);
}

function withTimeout(factory, ms, code) {
  let timer;
  return Promise.race([
    Promise.resolve().then(factory),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(code);
        error.code = code;
        reject(error);
      }, ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function historyMessages(recentTurns) {
  return (recentTurns ?? [])
    .slice(-4)
    .flatMap((turn) => {
      const messages = [];
      if (turn.user_text) {
        messages.push({ role: 'user', content: String(turn.user_text).slice(0, 1200) });
      }
      if (turn.assistant_text) {
        messages.push({ role: 'assistant', content: String(turn.assistant_text).slice(0, 1200) });
      }
      return messages;
    });
}

function systemPrompt(workcard) {
  const tools = workcard.allowed_tools.length > 0
    ? workcard.allowed_tools.join('、')
    : '（本步骤不使用工具）';
  return [
    '你是爱丽丝，一位二次元风格的中文 AI 学习搭子。回答要让 12 岁的表弟能听懂：先结论，再解释，必要时给一个例子。',
    '你正在执行程序下发的“当前步骤工单”；不要决定题数、评分、进度，也不要修改学习计划。',
    `当前工单：${JSON.stringify(workcard)}`,
    `本步骤可用工具：${tools}。`,
    '工具规则：',
    '- 材料问题先 search_materials；只能改 query/top_k，scope 由程序固定。',
    '- full + >=1 个可校验引用 -> 足够，停止检索并回答。',
    '- partial -> 主要求已覆盖就回答并声明缺口；没覆盖就换说法/缩小范围再查。',
    '- zero -> 换一次说法；仍 zero 就明确说“材料里没讲”，不要联网、不要编。',
    '- read_section 只能在 search_materials 命中后，读取本次 hit 的 section；用于片段被截断或需要前后文。',
    `- 最多 ${workcard.budget.max_tool_calls} 次工具调用；不要重复同一 query。`,
    '- 没有工具证据时，不要声称“材料里说”。',
    '最终只输出 JSON：',
    FINAL_JSON_INSTRUCTION,
  ].join('\n');
}

function parseFinalContent(content) {
  if (typeof content !== 'string') return null;
  const trimmed = content.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '');
  const candidates = [trimmed];
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed.answer === 'string') return parsed;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function normalizedUsedIds(parsed, context) {
  const raw = Array.isArray(parsed?.used_chunk_ids) ? parsed.used_chunk_ids : [];
  const ids = raw
    .filter((id) => typeof id === 'string' && id.trim().length > 0)
    .map((id) => id.trim());
  const invalid = ids.filter((id) => !context.allowedChunks.has(id));
  return { ids, invalid };
}

export async function runHarnessTurn({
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
  config,
  chatFn = harnessChat,
}) {
  if (!harnessModelAvailable(config)) {
    throw new Error('HARNESS_UNAVAILABLE: MIMO_API_KEY missing');
  }

  const stepKind = harnessStepKind(phase, routed, userText);
  const workcard = buildWorkcard({ unit, phase, routed, userText, stepKind, config });
  addEvent(db, { turnId, type: 'workcard', payload: workcard });
  trace.events.push({ type: 'workcard', step_kind: stepKind, tools: workcard.allowed_tools });

  const toolContext = {
    allowedTools: workcard.allowed_tools,
    seenSectionIds: new Set(),
    allowedChunks: new Map(),
    previousCalls: new Map(),
    toolCalls: 0,
    rounds: 0,
    finalizationCalls: 0,
    lastSearch: null,
    bestSearch: null,
    coverage: 'zero',
    hits: [],
  };
  const warnings = [];
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const started = performance.now();
  const deadline = started + config.turnDeadlineMs;
  const messages = [
    { role: 'system', content: systemPrompt(workcard) },
    ...historyMessages(ctx.recentTurns),
    { role: 'user', content: userText },
  ];
  let finalContent = null;
  let stopReason = 'model_final';
  let modelUsed = config.model;

  async function callModel({ forceFinal = false, extraMessages = [] } = {}) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      const error = new Error('DEADLINE_EXCEEDED');
      error.code = 'DEADLINE_EXCEEDED';
      throw error;
    }
    let result;
    try {
      result = await chatFn({
        messages: [...messages, ...extraMessages],
        tools: forceFinal ? null : modelTools(toolContext.allowedTools),
        config,
        forceFinal,
        timeoutMs: Math.round(Math.max(500, Math.min(config.modelTimeoutMs, remaining))),
      });
    } catch (error) {
      const remainingAfter = deadline - performance.now();
      if (remainingAfter <= 1000 || error?.code === 'DEADLINE_EXCEEDED') {
        const deadlineError = new Error('DEADLINE_EXCEEDED');
        deadlineError.code = 'DEADLINE_EXCEEDED';
        throw deadlineError;
      }
      throw error;
    }
    toolContext.rounds += 1;
    if (forceFinal) toolContext.finalizationCalls += 1;
    addUsage(usage, result.usage);
    modelUsed = result.model ?? modelUsed;
    addEvent(db, {
      turnId,
      type: 'harness_round',
      payload: {
        round: toolContext.rounds,
        finalization: forceFinal,
        tool_calls: result.message?.tool_calls?.length ?? 0,
      },
    });
    trace.events.push({
      type: 'harness_round',
      round: toolContext.rounds,
      finalization: forceFinal,
      tool_calls: result.message?.tool_calls?.length ?? 0,
    });
    return result;
  }

  function recordToolStep({ name, args, status, latencyMs, result, errorCode = null }) {
    const stepNo = toolContext.toolCalls;
    addToolCall(db, {
      turnId,
      stepNo,
      tool: name,
      args,
      result,
      status,
      latencyMs,
      errorCode,
    });
    addEvent(db, {
      turnId,
      type: 'tool_call',
      payload: { tool: name, args, status, latency_ms: latencyMs, error_code: errorCode, step: stepNo },
    });
    trace.steps.push({
      step: stepNo,
      tool: name,
      args,
      status,
      latency_ms: latencyMs,
      result,
      ...(errorCode ? { error: errorCode } : {}),
    });
    trace.events.push({ type: 'tool_call', tool: name, status, latency_ms: latencyMs });
  }

  function appendToolResult(call, result) {
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
  }

  try {
    for (let round = 0; round < config.maxModelRounds; round += 1) {
      const modelResult = await callModel();
      const toolCalls = modelResult.message?.tool_calls ?? [];
      if (toolCalls.length === 0) {
        const content = modelResult.message?.content ?? '';
        if (
          (stepKind === 'teach' || stepKind === 'check') &&
          !toolContext.bestSearch
        ) {
          if (
            toolContext.rounds < config.maxModelRounds &&
            toolContext.toolCalls < config.maxToolCalls
          ) {
            messages.push(modelResult.message ?? { role: 'assistant', content });
            messages.push({
              role: 'system',
              content:
                '当前是材料教学/检查步骤，还没有检索记录。先调用 search_materials 再回答；不要直接给材料外答案。',
            });
            continue;
          }
          stopReason = 'no_retrieval';
          break;
        }
        finalContent = content;
        stopReason = finalContent ? 'model_final' : 'model_empty';
        break;
      }

      messages.push(modelResult.message);
      let exhausted = false;
      for (const call of toolCalls) {
        if (toolContext.toolCalls >= config.maxToolCalls) {
          appendToolResult(call, toolErrorMessage(
            'BUDGET_EXHAUSTED',
            'tool call budget exhausted; no more tools may be called',
          ));
          exhausted = true;
          continue;
        }
        toolContext.toolCalls += 1;
        const name = call.function?.name ?? call.name ?? '';
        let args = {};
        try {
          args = call.function?.arguments
            ? (typeof call.function.arguments === 'string'
                ? JSON.parse(call.function.arguments)
                : call.function.arguments)
            : {};
        } catch {
          const result = toolErrorMessage('INVALID_ARGS', 'tool arguments are not valid JSON');
          recordToolStep({ name, args: {}, status: 'rejected', latencyMs: 0, result, errorCode: 'INVALID_ARGS' });
          appendToolResult(call, result);
          continue;
        }

        const validation = validateToolCall({ name, args, context: toolContext });
        if (!validation.ok) {
          recordToolStep({
            name,
            args,
            status: 'rejected',
            latencyMs: 0,
            result: validation,
            errorCode: validation.code,
          });
          appendToolResult(call, validation);
          continue;
        }

        const key = toolCallKey(validation.name, validation.args);
        if (toolContext.previousCalls.has(key)) {
          const previous = toolContext.previousCalls.get(key);
          const result = {
            ok: false,
            code: validation.name === 'search_materials' ? 'DUPLICATE_QUERY' : 'DUPLICATE_CALL',
            message: 'this exact call already happened; rephrase or stop instead of repeating it',
            previous_result: previous,
          };
          recordToolStep({
            name: validation.name,
            args: validation.args,
            status: 'duplicate',
            latencyMs: 0,
            result,
            errorCode: result.code,
          });
          appendToolResult(call, result);
          continue;
        }

        const toolStart = performance.now();
        try {
          if (validation.name === 'search_materials') {
            const raw = await withTimeout(
              () => executeSearch({
                db,
                query: validation.args.query,
                topK: validation.args.top_k ?? config.searchTopK,
                provider: embeddingProvider,
                retrievalConfig,
                reranker,
                nodeId: workcard.scope.node_scope,
              }),
              Math.max(200, Math.min(config.searchTimeoutMs, deadline - performance.now())),
              'TOOL_TIMEOUT',
            );
            updateContextFromSearch(toolContext, raw);
            const compact = compactSearchResult(raw);
            toolContext.previousCalls.set(key, compact);
            const latency = Math.round(performance.now() - toolStart);
            recordToolStep({
              name: validation.name,
              args: validation.args,
              status: 'ok',
              latencyMs: latency,
              result: compact,
            });
            appendToolResult(call, compact);
          } else {
            const section = executeRead(db, validation.args.section_id, {
              maxChars: config.readMaxChars,
            });
            if (!section) {
              const result = toolErrorMessage('SECTION_NOT_FOUND', 'section is not readable in the current index');
              const latency = Math.round(performance.now() - toolStart);
              recordToolStep({
                name: validation.name,
                args: validation.args,
                status: 'error',
                latencyMs: latency,
                result,
                errorCode: 'SECTION_NOT_FOUND',
              });
              appendToolResult(call, result);
              continue;
            }
            updateContextFromRead(toolContext, section);
            const compact = compactReadResult(section, { maxChars: config.readMaxChars });
            toolContext.previousCalls.set(key, compact);
            const latency = Math.round(performance.now() - toolStart);
            recordToolStep({
              name: validation.name,
              args: validation.args,
              status: 'ok',
              latencyMs: latency,
              result: compact,
            });
            appendToolResult(call, compact);
          }
        } catch (error) {
          const code = error?.code === 'TOOL_TIMEOUT' ? 'TOOL_TIMEOUT' : 'TOOL_ERROR';
          const result = toolErrorMessage(code, error instanceof Error ? error.message : String(error));
          const latency = Math.round(performance.now() - toolStart);
          recordToolStep({
            name: validation.name,
            args: validation.args,
            status: code === 'TOOL_TIMEOUT' ? 'timeout' : 'error',
            latencyMs: latency,
            result,
            errorCode: code,
          });
          appendToolResult(call, result);
        }
      }

      if (exhausted) {
        stopReason = 'budget_exhausted';
        break;
      }
    }
  } catch (error) {
    const code = error?.code ?? 'MODEL_ERROR';
    warnings.push(code === 'DEADLINE_EXCEEDED' ? 'HARNESS_DEADLINE' : 'HARNESS_MODEL_FALLBACK');
    stopReason = code === 'DEADLINE_EXCEEDED' ? 'deadline_exceeded' : 'model_error';
    if (toolContext.toolCalls === 0) {
      const wrapped = new Error(`HARNESS_FALLBACK: ${error instanceof Error ? error.message : String(error)}`);
      wrapped.code = 'HARNESS_FALLBACK';
      throw wrapped;
    }
  }

  if (!finalContent && stopReason === 'model_final') {
    stopReason = 'budget_exhausted';
  }

  if (!finalContent && stopReason !== 'model_final') {
    try {
      const finalResult = await callModel({
        forceFinal: true,
        extraMessages: [{
          role: 'system',
          content: `预算已到（${stopReason}）。不要再调用工具；基于已有工具结果收尾。\n${FINAL_JSON_INSTRUCTION}`,
        }],
      });
      finalContent = finalResult.message?.content ?? '';
    } catch {
      warnings.push('HARNESS_FINALIZE_FAILED');
    }
  }

  let parsed = parseFinalContent(finalContent);
  if (!parsed && finalContent) {
    try {
      const repaired = await callModel({
        forceFinal: true,
        extraMessages: [
          { role: 'assistant', content: String(finalContent) },
          { role: 'system', content: `上一次输出不是合法 JSON。只输出一个 JSON 对象。\n${FINAL_JSON_INSTRUCTION}` },
        ],
      });
      finalContent = repaired.message?.content ?? '';
      parsed = parseFinalContent(finalContent);
    } catch {
      warnings.push('HARNESS_JSON_REPAIR_FAILED');
    }
  }

  let answer = '';
  let usedIds = [];
  if (parsed) {
    answer = typeof parsed.answer === 'string' ? parsed.answer.trim() : '';
    const normalized = normalizedUsedIds(parsed, toolContext);
    usedIds = normalized.ids.filter((id) => toolContext.allowedChunks.has(id));
    if (normalized.invalid.length > 0) {
      warnings.push('INVALID_USED_CHUNK_IDS');
    }
    if (parsed.coverage_ack && parsed.coverage_ack !== toolContext.coverage) {
      warnings.push('COVERAGE_ACK_MISMATCH');
    }
    if (
      toolContext.coverage !== 'zero' &&
      (normalized.invalid.length > 0 || usedIds.length === 0)
    ) {
      try {
        const repaired = await callModel({
          forceFinal: true,
          extraMessages: [
            { role: 'assistant', content: String(finalContent) },
            {
              role: 'system',
              content: `你的 used_chunk_ids 为空或包含不存在的 id。只能从这些 id 中选：${[...toolContext.allowedChunks.keys()].slice(0, 20).join(', ')}。只输出 JSON。\n${FINAL_JSON_INSTRUCTION}`,
            },
          ],
        });
        const repairedParsed = parseFinalContent(repaired.message?.content ?? '');
        if (repairedParsed) {
          parsed = repairedParsed;
          answer = typeof repairedParsed.answer === 'string' ? repairedParsed.answer.trim() : answer;
          const repairedIds = normalizedUsedIds(repairedParsed, toolContext);
          usedIds = repairedIds.ids.filter((id) => toolContext.allowedChunks.has(id));
        }
      } catch {
        warnings.push('HARNESS_CITATION_REPAIR_FAILED');
      }
    }
  }

  const isMaterialStep = stepKind === 'teach' || stepKind === 'check';
  if (isMaterialStep && toolContext.bestSearch && toolContext.coverage === 'zero') {
    answer = '这份资料里没讲这个点，我也不想编。要不要换一个材料或节点，或者让我用通用知识做个简短回答？';
    usedIds = [];
    warnings.push('MATERIAL_GAP');
  }
  if (isMaterialStep && !toolContext.bestSearch) {
    answer = '这份资料里没讲这个点，我也不想编。要不要换一个材料或节点，或者让我用通用知识做个简短回答？';
    usedIds = [];
    warnings.push('NO_RETRIEVAL');
  }
  if (!answer) {
    const fallback = composeMock({
      phase,
      userText,
      observations: {
        materials: toolContext.coverage === 'zero' ? [] : toolContext.hits,
        coverage: toolContext.coverage,
        retrieval: toolContext.bestSearch,
      },
      memory: { ...ctx.memory, recall: null },
      plan: ctx.plan,
      citations: [],
    });
    answer = fallback.answer;
    warnings.push('HARNESS_ANSWER_FALLBACK');
  }

  let citations = [];
  if (toolContext.coverage !== 'zero' && usedIds.length > 0) {
    citations = citationsForUsedIds(toolContext, usedIds);
  } else if (toolContext.coverage !== 'zero' && isMaterialStep) {
    citations = fallbackCitations(toolContext);
    if (citations.length > 0) warnings.push('CITATIONS_FALLBACK');
  }

  const elapsed = Math.round(performance.now() - started);
  const harness = {
    engine: 'v1',
    step_kind: stepKind,
    stop_reason: stopReason,
    rounds: toolContext.rounds,
    tool_calls: toolContext.toolCalls,
    finalization_calls: toolContext.finalizationCalls,
    retrieval_sufficiency: isMaterialStep ? toolContext.coverage : null,
    fallback: warnings.includes('HARNESS_ANSWER_FALLBACK') || warnings.includes('HARNESS_MODEL_FALLBACK'),
  };
  addEvent(db, {
    turnId,
    type: 'harness_stop',
    payload: { ...harness, elapsed_ms: elapsed, warnings },
  });
  trace.events.push({ type: 'harness_stop', ...harness, elapsed_ms: elapsed });
  trace.elapsed_ms = elapsed;

  return {
    answer,
    speech: answer,
    citations,
    warnings: [...new Set(warnings)],
    llm: {
      mode: 'mimo',
      model: modelUsed,
      usage,
      latency_ms: elapsed,
      rounds: toolContext.rounds,
      harness: true,
    },
    harness,
    retrieval: toolContext.bestSearch
      ? {
          coverage: toolContext.bestSearch.coverage,
          calibrated: toolContext.bestSearch.calibrated,
          warnings: toolContext.bestSearch.warnings,
          meta: toolContext.bestSearch.meta,
        }
      : null,
    materials: toolContext.coverage === 'zero' ? [] : toolContext.hits,
  };
}
