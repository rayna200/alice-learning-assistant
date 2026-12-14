import { performance } from 'node:perf_hooks';
import { addEvent, addToolCall } from '../db.mjs';
import { compose as composeMock } from '../mock-llm.mjs';
import { personaPrompt } from '../persona.mjs';
import {
  GENERAL_FALLBACK_LABEL,
  STRICT_MATERIAL_MESSAGE,
  ensureGeneralLabel,
} from '../general.mjs';
import { buildWorkcard } from './workcard.mjs';
import { harnessChat, harnessModelAvailable } from './llm.mjs';
import { harnessStepKind } from './config.mjs';
import { searchMaterials } from '../tools.mjs';
import {
  citationsForUsedIds,
  compactReadResult,
  compactSearchResult,
  executeTool,
  fallbackCitations,
  modelTools,
  toolCallKey,
  toolErrorMessage,
  updateContextFromSearch,
  validateToolCall,
} from './tools.mjs';

const FINAL_JSON_INSTRUCTION = [
  '只输出一个 JSON 对象，不要 Markdown，不要解释。',
  '格式：{"answer":"给用户看的中文回答","used_hit_indexes":[1],"used_chunk_ids":["chk_..."],"coverage_ack":"full|partial|zero","refused":false}',
  '优先用 used_hit_indexes：材料片段编号从 1 开始；也可以给 used_chunk_ids。',
  'used_hit_indexes / used_chunk_ids 只能来自本回合给出的材料；没有用材料就填空数组。',
  'answer 里不要写编号、chunk_id、URL、工具 JSON 或内部字段。',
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

function systemPrompt(workcard, tone = 'normal') {
  if (workcard.step.kind === 'chat') {
    return [
      personaPrompt(tone),
      '本步骤是闲聊：不使用工具，不需要检索。',
      `当前只读上下文：${JSON.stringify(workcard.context_snapshot)}`,
      '直接用中文回答 1-3 句；不要输出 JSON，不要提 chunk、工具或内部字段。',
    ].join('\n');
  }
  const tools = workcard.allowed_tools.length > 0
    ? workcard.allowed_tools.join('、')
    : '（本步骤不使用工具）';
  return [
    personaPrompt(tone),
    '回答要让 12 岁的表弟能听懂：先结论，再解释，必要时给一个例子。',
    '你正在执行程序下发的“当前步骤工单”；不要决定题数、评分、进度，也不要修改学习计划。',
    `当前工单：${JSON.stringify(workcard)}`,
    `本步骤可用工具：${tools}。`,
    '工具规则：',
    '- 材料问题先 search_materials；只能改 query/top_k，scope 由程序固定。',
    '- full + >=1 个可校验引用 -> 足够，停止检索并回答。',
    '- partial -> 主要求已覆盖就回答并声明缺口；没覆盖就换说法/缩小范围再查。',
    '- zero -> 换一次说法；仍 zero 时停止检索，按程序在收尾阶段给出的兜底策略回答。',
    '- read_section 只能在 search_materials 命中后，读取本次 hit 的 section；用于片段被截断或需要前后文。',
    `- 最多 ${workcard.budget.max_tool_calls} 次工具调用；不要重复同一 query。`,
    '- 没有工具证据时，不要声称“材料里说”。',
    '最终只输出 JSON：',
    FINAL_JSON_INSTRUCTION,
  ].join('\n');
}

function materialSystemPrompt(tone, coverage, strictMaterial) {
  return [
    personaPrompt(tone),
    '材料已由程序检索完成；本步骤不使用工具。',
    '只依据随后给出的材料片段回答，不要编造片段外的事实。',
    strictMaterial ? '当前是严格材料模式，只按材料回答。' : '',
    coverage === 'partial'
      ? '覆盖是 partial：只回答片段覆盖的部分，并明确说其余部分材料没展开。'
      : '',
    '只输出 JSON：{"answer":"...","used_hit_indexes":[1],"coverage_ack":"full|partial|zero"}',
    'used_hit_indexes 只能从材料片段编号中选择；没有用材料就填空数组。',
    'answer 里不要写编号、chunk_id、URL 或工具字段。',
    '用中文回答，先结论，再解释；2-6 句。',
  ].filter(Boolean).join('\n');
}

function formatMaterialHits(hits, maxHits = 3, maxChars = 1200) {
  return hits
    .slice(0, maxHits)
    .map((hit, index) => {
      const page = hit.page ? `（p.${hit.page}）` : '';
      const title = [hit.material_title, hit.chapter, hit.section].filter(Boolean).join(' · ');
      return `[${index + 1}] ${title}${page}\n${String(hit.text ?? '').slice(0, maxChars)}`;
    })
    .join('\n\n');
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

function normalizedUsedIds(parsed, context, hits = []) {
  const indexes = Array.isArray(parsed?.used_hit_indexes) ? parsed.used_hit_indexes : [];
  if (indexes.length > 0) {
    const invalid = indexes.filter((value) => {
      const number = Number(value);
      return !Number.isInteger(number) || number < 1 || number > hits.length;
    });
    const ids = indexes
      .map((value) => Number(value))
      .filter((number) => Number.isInteger(number) && number >= 1 && number <= hits.length)
      .map((number) => hits[number - 1]?.chunk_id)
      .filter(Boolean);
    return { ids, invalid: invalid.map(String) };
  }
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
  tone = 'normal',
  strictMaterial = false,
  retrievalQuery = null,
  retrievalTopK = null,
  onEvent = null,
}) {
  if (!harnessModelAvailable(config)) {
    throw new Error('HARNESS_UNAVAILABLE: MIMO_API_KEY missing');
  }

  const stepKind = harnessStepKind(phase, routed, userText);
  const workcard = buildWorkcard({ unit, phase, routed, userText, stepKind, config, ctx });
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
    { role: 'system', content: systemPrompt(workcard, tone) },
    ...historyMessages(ctx.recentTurns),
    { role: 'user', content: userText },
  ];
  let finalContent = null;
  let parsed = null;
  let stopReason = 'model_final';
  let modelUsed = config.model;

  async function callModel({
    forceFinal = false,
    extraMessages = [],
    messageOverride = null,
    responseFormat = null,
  } = {}) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      const error = new Error('DEADLINE_EXCEEDED');
      error.code = 'DEADLINE_EXCEEDED';
      throw error;
    }
    onEvent?.({
      type: 'progress',
      stage: 'compose',
      label: forceFinal ? '整理答案' : '思考',
      round: toolContext.rounds + 1,
    });
    let result;
    try {
      result = await chatFn({
        messages: messageOverride ?? [...messages, ...extraMessages],
        tools: forceFinal ? null : modelTools(toolContext.allowedTools),
        config,
        forceFinal,
        responseFormat,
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

  async function generalFallback({ label }) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      const error = new Error('DEADLINE_EXCEEDED');
      error.code = 'DEADLINE_EXCEEDED';
      throw error;
    }
    onEvent?.({
      type: 'progress',
      stage: 'general',
      label: '用通用知识回答',
    });
    const generalMessages = [
      {
        role: 'system',
        content: [
          personaPrompt(tone),
          '本步骤是一般知识问答：不使用用户材料，不用工具。',
          '用中文直接回答，先给结论，再给一两句解释；总长度 1-4 句。',
          '不要写“通用知识”前缀，界面会统一标注。',
          '不要声称来自材料，不要提 chunk、工具或内部字段。',
          '不确定就直说不知道，不要编造细节。',
        ].join('\n'),
      },
      ...historyMessages(ctx.recentTurns),
      { role: 'user', content: userText },
    ];
    const result = await chatFn({
      messages: generalMessages,
      tools: null,
      config,
      forceFinal: true,
      timeoutMs: Math.round(Math.max(500, Math.min(config.modelTimeoutMs, remaining))),
    });
    toolContext.rounds += 1;
    addUsage(usage, result.usage);
    modelUsed = result.model ?? modelUsed;
    const content = String(result.message?.content ?? '').trim();
    const parsed = parseFinalContent(content);
    const raw = String(parsed?.answer ?? content).trim();
    if (!raw) throw new Error('EMPTY_GENERAL_ANSWER');
    addEvent(db, { turnId, type: 'general_fallback', payload: { label } });
    trace.events.push({ type: 'general_fallback', label });
    return ensureGeneralLabel(raw, label);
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
    onEvent?.({
      type: 'progress',
      stage: name === 'search_materials' ? 'search' : name === 'read_section' ? 'read' : 'tool',
      label:
        name === 'search_materials'
          ? status === 'ok'
            ? '检索完成'
            : '检索遇到问题'
          : name === 'read_section'
            ? '读章节'
            : `执行 ${name}`,
      tool: name,
      status,
      latency_ms: latencyMs,
    });
  }

  function appendToolResult(call, result) {
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
  }

  async function programSearch(query, topK) {
    const toolStart = performance.now();
    toolContext.toolCalls += 1;
    const toolTimeout = Math.max(200, Math.min(config.searchTimeoutMs, deadline - performance.now()));
    onEvent?.({ type: 'progress', stage: 'search', label: '正在检索材料', tool: 'search_materials' });
    try {
      const result = await withTimeout(
        () => searchMaterials({
          db,
          query,
          nodeId: workcard.scope.node_scope,
          topK,
          provider: embeddingProvider,
          config: retrievalConfig,
          reranker,
        }),
        toolTimeout,
        'TOOL_TIMEOUT',
      );
      const compact = compactSearchResult(result);
      updateContextFromSearch(toolContext, result);
      toolContext.previousCalls.set(toolCallKey('search_materials', { query, top_k: topK }), compact);
      const latency = Math.round(performance.now() - toolStart);
      recordToolStep({
        name: 'search_materials',
        args: { query, top_k: topK },
        status: 'ok',
        latencyMs: latency,
        result: compact,
      });
      return result;
    } catch (error) {
      const code = error?.code === 'TOOL_TIMEOUT' ? 'TOOL_TIMEOUT' : 'TOOL_ERROR';
      const result = toolErrorMessage(code, error instanceof Error ? error.message : String(error));
      const latency = Math.round(performance.now() - toolStart);
      recordToolStep({
        name: 'search_materials',
        args: { query, top_k: topK },
        status: code === 'TOOL_TIMEOUT' ? 'timeout' : 'error',
        latencyMs: latency,
        result,
        errorCode: code,
      });
      return null;
    }
  }

  const isMaterialStep = stepKind === 'teach' || stepKind === 'check';
  let answer = '';
  let usedIds = [];
  let materialGap = false;
  let materialHandled = false;

  if (isMaterialStep) {
    const query = retrievalQuery || userText;
    const topK = retrievalTopK ?? config.searchTopK;
    const search = await programSearch(query, topK);
    if (!search || toolContext.coverage === 'zero') {
      materialHandled = true;
      materialGap = true;
      usedIds = [];
      if (strictMaterial) {
        answer = STRICT_MATERIAL_MESSAGE;
        stopReason = 'strict_material';
        warnings.push('STRICT_MATERIAL');
      } else {
        try {
          answer = await generalFallback({ label: GENERAL_FALLBACK_LABEL });
          stopReason = 'general_fallback';
          warnings.push(search ? 'GENERAL_FALLBACK' : 'NO_RETRIEVAL');
        } catch {
          answer = '材料里没讲，我暂时不能用通用知识回答；你可以换个问法。';
          stopReason = 'general_fallback_failed';
          warnings.push('GENERAL_FALLBACK_FAILED');
        }
      }
    } else {
      messages[0] = {
        role: 'system',
        content: materialSystemPrompt(tone, toolContext.coverage, strictMaterial),
      };
      messages.splice(messages.length - 1, 0, {
        role: 'system',
        content: `程序已完成材料检索，请直接基于以下片段回答，不要调用工具。\n\n${formatMaterialHits(toolContext.hits)}`,
      });
      toolContext.allowedTools = [];
    }
  }

  if (!materialHandled) {
  try {
    for (let round = 0; round < config.maxModelRounds; round += 1) {
      const modelResult = isMaterialStep
        ? await callModel({ forceFinal: true, responseFormat: { type: 'json_object' } })
        : await callModel();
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
        const toolTimeout = validation.name === 'search_materials'
          ? Math.max(200, Math.min(config.searchTimeoutMs, deadline - performance.now()))
          : Math.max(200, Math.min(config.readTimeoutMs, deadline - performance.now()));
        try {
          const execution = await withTimeout(
            () => executeTool({
              name: validation.name,
              args: validation.args,
              context: Object.assign(toolContext, {
                db,
                unit,
                conversation,
                ctx,
                config,
                embeddingProvider,
                retrievalConfig,
                reranker,
                nodeId: workcard.scope.node_scope,
                programInvocation: false,
              }),
            }),
            toolTimeout,
            'TOOL_TIMEOUT',
          );
          if (!execution.ok) {
            const latency = Math.round(performance.now() - toolStart);
            recordToolStep({
              name: validation.name,
              args: validation.args,
              status: 'error',
              latencyMs: latency,
              result: execution,
              errorCode: execution.code ?? 'TOOL_ERROR',
            });
            appendToolResult(call, execution);
            continue;
          }
          const compact = validation.name === 'search_materials'
            ? compactSearchResult(execution.result)
            : compactReadResult(execution.result, { maxChars: config.readMaxChars });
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
        responseFormat: isMaterialStep ? { type: 'json_object' } : null,
        extraMessages: [{
          role: 'system',
          content: `预算已到（${stopReason}）。不要再调用工具；基于已有材料收尾。\n${FINAL_JSON_INSTRUCTION}`,
        }],
      });
      finalContent = finalResult.message?.content ?? '';
    } catch {
      warnings.push('HARNESS_FINALIZE_FAILED');
    }
  }

  parsed = parseFinalContent(finalContent);
  if (!parsed && finalContent && stepKind !== 'chat') {
    try {
      const repaired = await callModel({
        forceFinal: true,
        responseFormat: isMaterialStep ? { type: 'json_object' } : null,
        extraMessages: [
          { role: 'assistant', content: String(finalContent) },
          { role: 'system', content: `上一次输出不是合法 JSON。只输出一个 JSON 对象。\n${FINAL_JSON_INSTRUCTION}` },
        ],
      });
      finalContent = repaired.message?.content ?? '';
      parsed = parseFinalContent(finalContent);
      if (!parsed) warnings.push('HARNESS_JSON_REPAIR_FAILED');
    } catch {
      warnings.push('HARNESS_JSON_REPAIR_FAILED');
    }
  }

  if (stepKind === 'chat') {
    answer = String(parsed?.answer ?? finalContent ?? '').trim();
  } else if (parsed) {
    answer = typeof parsed.answer === 'string' ? parsed.answer.trim() : '';
    const materialHits = toolContext.hits.slice(0, 3);
    const normalized = normalizedUsedIds(parsed, toolContext, materialHits);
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
          responseFormat: { type: 'json_object' },
          extraMessages: [
            { role: 'assistant', content: String(finalContent) },
            {
              role: 'system',
              content: `你的引用为空或不合法。只能从这些片段编号中选：1..${materialHits.length}（对应 ${materialHits.map((hit) => hit.chunk_id).join(', ')}）。只输出 JSON。\n${FINAL_JSON_INSTRUCTION}`,
            },
          ],
        });
        const repairedParsed = parseFinalContent(repaired.message?.content ?? '');
        if (repairedParsed) {
          parsed = repairedParsed;
          answer = typeof repairedParsed.answer === 'string' ? repairedParsed.answer.trim() : answer;
          const repairedIds = normalizedUsedIds(repairedParsed, toolContext, materialHits);
          usedIds = repairedIds.ids.filter((id) => toolContext.allowedChunks.has(id));
        }
      } catch {
        warnings.push('HARNESS_CITATION_REPAIR_FAILED');
      }
    }
  }
  }

  const modelSaysNoMaterial =
    toolContext.coverage === 'partial' && parsed?.coverage_ack === 'zero';
  if (
    !materialHandled &&
    isMaterialStep &&
    (!toolContext.bestSearch || toolContext.coverage === 'zero' || modelSaysNoMaterial)
  ) {
    materialGap = true;
    const noRetrieval = !toolContext.bestSearch;
    usedIds = [];
    if (strictMaterial) {
      answer = STRICT_MATERIAL_MESSAGE;
      warnings.push('STRICT_MATERIAL');
    } else {
      try {
        answer = await generalFallback({ label: GENERAL_FALLBACK_LABEL });
        warnings.push(noRetrieval ? 'NO_RETRIEVAL' : 'GENERAL_FALLBACK');
      } catch {
        answer = '材料里没讲，我暂时不能用通用知识回答；你可以换个问法。';
        warnings.push('GENERAL_FALLBACK_FAILED');
      }
    }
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
  if (!materialGap && toolContext.coverage !== 'zero' && usedIds.length > 0) {
    citations = citationsForUsedIds(toolContext, usedIds);
  } else if (!materialGap && toolContext.coverage !== 'zero' && isMaterialStep) {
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
