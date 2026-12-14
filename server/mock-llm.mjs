import { normalizeTone } from './persona.mjs';

const PHASES = ['explain', 'check', 'quiz', 'review', 'plan', 'chat'];
const KNOWLEDGE_RE = /什么是|是什么|为什么|如何|怎么|解释|区别|原理|流程|介绍|讲讲|说说|含义|作用|优缺点|对比|选型|方案|方法|步骤|指什么/;
const MATERIAL_REF_RE = /(材料|资料|笔记|课件|章节|这一节|那一节|这段|这篇|这本书|书里|文中|文档|PDF|你给的|我上传|知识库|作者|原文|上面说|刚才说)/iu;
const STUDY_TERM_EN_RE = /\b(?:RAG|Agent|LLM|AI|Transformer|embedding|chunk|token|prompt|API|SQL|LoRA|RLHF|QKV|Q\/K\/V|K\/V|TurnPlan|Outbox|Idempotency|Director|Guard|Scheduler|Memobase|Live2D|VRM|SSE|WebSocket|RRF|FTS|BM25|BGE|SQLite|Postgres|Redis|Flutter|Three\.?js)\b/iu;
const STUDY_TERM_CN_RE = /(检索|向量|大模型|模型|提示词|上下文|智能体|记忆|规划|工具调用|评估|护栏|微调|训练|推理|神经网络|深度学习|机器学习|算法|数据结构|代码|函数|数据库|部署|注意力|反向传播|梯度|损失函数|过拟合|正则化|卷积|位置编码|多智能体|工作流|向量数据库|检索增强|生成式|对齐|幻觉|越权|父子索引|索引|幂等|断点恢复|混合检索|重排|覆盖率|校准|召回|精排|切块|分块|向量化|语义搜索|工具链|任务拆解|上下文窗口|评测|回放|续播|投递|编排|导演|守卫|记忆服务|用户画像|情景记忆|事件总线|消息队列|状态机|超时|重试|限流|熔断|回滚|知识图谱|相似度|召回率|精确率|灰度|可观测|链路追踪|埋点)/u;
const GENERAL_MARKER_RE = /(哪一?年|几几年|什么时候|哪一天|谁|哪里|哪个国家|多少|为什么|为啥|如何|怎么|介绍|讲讲|说说|对比|区别|历史|地理|科学|物理|化学|生物|数学|天气|新闻|常识|生活|健康|法律|金融|国家|城市|首都|人口|面积|成立|建立|发明|发现|诞生|出生|去世)/u;
const DEFINITION_RE = /(什么是|是什么|指的是|解释一下|定义)/u;
const FOLLOW_UP_RE = /^(为什么|那|这|它|他|她|继续|还有|然后|所以|具体|举个例子|展开|再说|呢)/u;
const PLAN_RE = /(学习计划|制定.*计划|计划表|今天的计划|本周的计划|安排一下|怎么安排|今天.*(学什么|做什么|怎么学))/u;

function classifyScope(text, options = {}) {
  if (MATERIAL_REF_RE.test(text)) return 'material';
  if (STUDY_TERM_EN_RE.test(text) || STUDY_TERM_CN_RE.test(text)) return 'material';
  const previous = options.previousUserText;
  if (previous && FOLLOW_UP_RE.test(text) && text.replace(/\s+/gu, '').length <= 8) {
    return classifyScope(previous, {});
  }
  if (GENERAL_MARKER_RE.test(text)) return 'general';
  if (DEFINITION_RE.test(text)) return 'general';
  return 'ambiguous';
}

export function route(userText, options = {}) {
  const text = userText.trim();
  const previousUserText = options.recentTurns?.at(-1)?.user_text ?? options.previousUserText ?? null;
  if (/跳过|换一题|下一题|重复|再说一遍|停止|别说了/.test(text)) {
    return { phase: 'command', reason: 'keyword:command', needsKnowledge: false, startAssessment: false, scope: null };
  }
  if (/开始模拟面试|开始面试|模拟面试/.test(text)) {
    return { phase: 'interview', reason: 'keyword:start:interview', needsKnowledge: false, startAssessment: true, scope: null };
  }
  if (/开始复习/.test(text)) {
    return { phase: 'review', reason: 'keyword:start:review', needsKnowledge: false, startAssessment: true, scope: null };
  }
  if (/考考我|测验|出题|做题/.test(text)) {
    return { phase: 'quiz', reason: 'keyword:quiz', needsKnowledge: false, startAssessment: true, scope: null };
  }
  if (PLAN_RE.test(text)) {
    return { phase: 'plan', reason: 'keyword:plan', needsKnowledge: false, startAssessment: false, scope: null };
  }
  if (/上次|卡住|记得|忘|复习/.test(text)) {
    return { phase: 'review', reason: 'keyword:review', needsKnowledge: false, startAssessment: false, scope: null };
  }
  if (/检查|我说一遍|复述/.test(text)) {
    return { phase: 'check', reason: 'keyword:check', needsKnowledge: true, startAssessment: false, scope: 'material' };
  }
  const compact = text.replace(/\s+/gu, '');
  const isQuestion = /[?？]/u.test(text) && compact.length >= 6;
  if (KNOWLEDGE_RE.test(text) || isQuestion) {
    const scope = classifyScope(text, { previousUserText });
    return {
      phase: 'explain',
      reason: `scope:${scope}`,
      needsKnowledge: true,
      startAssessment: false,
      scope,
    };
  }
  return {
    phase: 'chat',
    reason: 'fallback:chat',
    needsKnowledge: false,
    startAssessment: false,
    scope: null,
  };
}

export function preface(phase, userText, options = {}) {
  const scoring = Boolean(options.scoring);
  const tone = normalizeTone(options.tone);
  const scope = options.scope;
  if (phase === 'quiz') return scoring ? '我们看看你刚才的回答。' : '好，我们来做个快速检查。';
  if (phase === 'interview') return scoring ? '谢谢你的回答，我来给反馈。' : '我来扮演面试官，先问一个问题。';
  if (phase === 'review') return scoring ? '我们看看这次复习的效果。' : '我们先复习上次卡住的地方。';
  if (phase === 'explain') {
    if (options.strictMaterial) return '现在是严格材料模式，我只按材料回答。';
    if (scope === 'general') {
      if (tone === 'serious') return '以下为通用知识回答。';
      if (tone === 'familiar') return '这个我直接答。';
      return '这个用通用知识直接答。';
    }
    if (tone === 'serious') return '开始检索材料。';
    if (tone === 'familiar') return '我先翻翻你的材料。';
    return '我先从你的材料里找一下，找不到就用通用知识补。';
  }
  if (phase === 'check') return '好，你先说，我来听有没有漏。';
  if (phase === 'command') return '收到。';
  if (phase === 'plan') return '我看一下你的学习计划。';
  if (tone === 'familiar') return '我在，你说。';
  return '';
}

export function affectFor(phase) {
  if (phase === 'quiz' || phase === 'check' || phase === 'interview') return 'curious';
  if (phase === 'review') return 'concerned';
  if (phase === 'chat') return 'happy';
  if (phase === 'command') return 'neutral';
  return 'thinking';
}

function citationsForMaterials(materials = []) {
  return materials.slice(0, 3).map((hit) => ({
    material_id: hit.material_id,
    material_title: hit.material_title,
    chapter: hit.chapter,
    section: hit.section,
    page: hit.page,
    quote: String(hit.text ?? '').slice(0, 80),
  }));
}

function questionPrompt(mode) {
  if (mode === 'interview') return '你按真实面试来回答，我来给反馈。';
  if (mode === 'review') return '先回忆一下，说完我帮你对。';
  return '用你自己的话说，说完我来评分。';
}

function formatSourceLabel(label) {
  if (!label) return '材料';
  const parts = [label.material_title];
  if (label.chapter && label.chapter !== label.material_title) parts.push(label.chapter);
  if (label.section) parts.push(label.section);
  const page = label.page ? `（p.${label.page}）` : '';
  return `${parts.filter(Boolean).join(' · ')}${page}`;
}

function bandText(band) {
  if (band === 'full') return '全对';
  if (band === 'half') return '对一半';
  if (band === 'off_topic') return '跑题';
  if (band === 'skipped') return '跳过';
  return band;
}

function composeGroundedQuestion(mode, observations) {
  const question = observations.quizPublic;
  if (!question) {
    const answer = '这个节点暂时没有题目；要不要先切回教学？';
    return { answer, speech: answer, citations: [] };
  }
  const source = formatSourceLabel(question.source_label);
  const answer = [
    `【${question.type_label ?? question.type}】第 ${question.index}/${question.total} 题：${question.question}`,
    question.business_context ? `场景：${question.business_context}` : '',
    `来源：${source}`,
    questionPrompt(mode),
  ]
    .filter(Boolean)
    .join('\n\n');
  return { answer, speech: answer, citations: [] };
}

function composeGroundedScore(mode, observations) {
  const attempt = observations.quizAttempt;
  const question = observations.quizPublic;
  const next = observations.quizNext;
  const missing = attempt.missing_points?.length
    ? `\n还差：${attempt.missing_points.join('、')}。`
    : '';
  let answer = `得分 ${attempt.score}/5（${bandText(attempt.band)}）。${attempt.feedback}${missing}`;

  if (attempt.band === 'half' || attempt.band === 'off_topic') {
    const material = observations.quizMaterials?.[0];
    if (material) answer += `\n\n我按材料补一下：${material.text.slice(0, 500)}`;
    if (observations.planChange) {
      answer += '\n\n我把这个薄弱点记下来了，并提议在计划里加 10 分钟复习，等你确认。';
    }
  }

  if (next) {
    answer += `\n\n下一题（${next.type_label ?? next.type}）：${next.question}\n\n来源：${formatSourceLabel(
      next.source_label,
    )}\n\n${questionPrompt(mode)}`;
  } else if (observations.quizComplete) {
    answer += '\n\n这组 5 道题做完了。';
  }

  return {
    answer,
    speech: answer,
    citations: citationsForMaterials(observations.quizMaterials ?? []),
  };
}

function composeQuestion(mode, observations) {
  const q = observations.question;
  if (!q) {
    const answer = '这个节点暂时没有题目；要不要先切回教学？';
    return { answer, speech: answer, citations: [] };
  }
  const weak = mode === 'review' ? (observations.memory?.weak_points ?? []) : [];
  const prefix = weak.length ? `上次卡在：${weak.join('、')}。\n\n` : '';
  const title =
    mode === 'interview' ? '面试官' : mode === 'review' ? '复习题' : `第 ${(q.index ?? 0) + 1} 题`;
  const answer = `${prefix}${title}：${q.question}\n\n${questionPrompt(mode)}`;
  return { answer, speech: answer, citations: [] };
}

function composeScore(mode, observations) {
  const scored = observations.score;
  const next = observations.question;
  const pct = Math.round(scored.score * 100);
  const matched = scored.matched.length
    ? `你提到了：${scored.matched.join('、')}。`
    : '这次没有提到关键点。';
  const missed = scored.missed.length ? `还差：${scored.missed.join('、')}。` : '';

  if (scored.passed) {
    const label =
      mode === 'interview' ? '回答得不错' : mode === 'review' ? '复习通过' : '这题过了';
    const nextLabel =
      mode === 'interview' ? '下一个问题' : mode === 'review' ? '下一道复习题' : '下一题';
    const nextText = next
      ? `\n\n${nextLabel}：${next.question}\n\n${questionPrompt(mode)}`
      : '';
    const answer = `得分 ${pct}。${label}。${matched}${missed}${nextText}`;
    return { answer, speech: answer, citations: [] };
  }

  const material = observations.materials?.[0];
  const reteach = material ? `我先用材料补一下：${material.text}` : `我先补一下：${scored.expected}`;
  const planNote = observations.planChange
    ? '\n\n我把这个薄弱点记下来了，并提议在计划里加 10 分钟复习，等你确认。'
    : '';
  const answer = `得分 ${pct}，还没过。${matched}${missed}\n\n${reteach}${planNote}`;
  return {
    answer,
    speech: answer,
    citations: citationsForMaterials(observations.materials),
  };
}

function shortenSentence(sentence, max = 220) {
  if (sentence.length <= max) return sentence;
  const cut = sentence.slice(0, max);
  const boundary = Math.max(
    ...['。', '！', '？', '；', '.', '!', '?', ';'].map((marker) => cut.lastIndexOf(marker)),
  );
  return boundary >= 80 ? cut.slice(0, boundary + 1) : `${cut}…`;
}

function splitSentences(text) {
  return String(text ?? '')
    .replace(/\r/gu, '')
    .replace(/\n+/gu, ' ')
    .split(/(?<=[。！？；!?;])\s*/u)
    .map((sentence) => sentence.replace(/^[\s>*#\-+]+/u, '').trim())
    .filter(
      (sentence) =>
        sentence.length >= 18 &&
        !/(?:flowchart|S\d+\[|-->|----------)/u.test(sentence),
    );
}

function sentenceScore(sentence, query) {
  const compact = sentence.replace(/\s+/gu, '');
  const queryText = String(query ?? '').toLowerCase();
  const terms = [...new Set(queryText.replace(/[^\p{L}\p{N}]+/gu, ' ').split(/\s+/u).filter(Boolean))];
  const overlap = terms.filter((term) => sentence.toLowerCase().includes(term)).length;
  const noise = (sentence.match(/[|{}[\]<>+]/gu) ?? []).length / Math.max(compact.length, 1);
  return overlap * 3 + Math.min(compact.length, 220) / 220 - noise * 8;
}

function bestSentence(hit, query) {
  const sentences = splitSentences(hit.text);
  if (sentences.length === 0) return '';
  return shortenSentence(
    sentences
      .map((sentence) => ({ sentence, score: sentenceScore(sentence, query) }))
      .sort((a, b) => b.score - a.score)[0].sentence,
  );
}

function composeFromMaterials(materialHits, coverage, query) {
  const picked = [];
  const seenSections = new Set();
  const seenSentences = new Set();
  const candidates = [...materialHits].sort(
    (a, b) => (b.rerank_score ?? b.dense_score ?? -1) - (a.rerank_score ?? a.dense_score ?? -1),
  );
  for (const hit of candidates) {
    const sectionKey = hit.section_id ?? hit.heading_path;
    if (!hit.text || seenSections.has(sectionKey)) continue;
    const sentence = bestSentence(hit, query);
    if (!sentence || seenSentences.has(sentence)) continue;
    seenSections.add(sectionKey);
    seenSentences.add(sentence);
    picked.push({ hit, sentence });
    if (picked.length === 2) break;
  }
  if (picked.length === 0) return null;
  const partial = coverage === 'partial';
  const lead = partial ? '这份材料只覆盖了一部分：' : '材料里主要讲到：';
  const body = picked.map(({ sentence }) => sentence).join('\n\n');
  const gap = partial ? '\n\n其余部分材料里没有展开。' : '';
  return {
    answer: `${lead}${body}${gap}`,
    speech: partial
      ? '材料只覆盖了一部分，我先讲已经覆盖的内容。'
      : '我先按你材料里的说法讲，再把来源列出来。',
    citations: [],
    source_hits: picked.map(({ hit }) => hit),
  };
}

export function compose({ phase, userText, observations, memory, plan, citations }) {
  if (phase === 'command') {
    const action =
      observations.command?.action ??
      (/停止|别说了/.test(userText)
        ? 'stop'
        : /重复|再说一遍/.test(userText)
          ? 'repeat'
          : 'skip');
    const current = observations.command?.activeQuestion;
    if (action === 'repeat') {
      const answer = current ? `我再念一遍：${current.question}` : '现在没有正在进行的题目。';
      return { answer, speech: answer, citations: [], command: { action } };
    }
    if (observations.quizPublic) {
      return {
        ...composeGroundedQuestion(observations.question?.mode ?? 'quiz', observations),
        command: { action },
      };
    }
    if (observations.question) {
      const mode = observations.question.mode ?? 'quiz';
      const answer = `好，换一题：${observations.question.question}\n\n${questionPrompt(mode)}`;
      return { answer, speech: answer, citations: [], command: { action } };
    }
    const answer = action === 'stop' ? '好，先停在这里。' : '好，跳过这一题。';
    return { answer, speech: answer, citations: [], command: { action } };
  }

  if (phase === 'plan') {
    const items = observations.plan?.items ?? plan ?? [];
    const answer =
      items.length === 0
        ? '今天还没有排计划。我建议先复习 Q/K/V，再读 RAG 的 2.2 节，20 分钟就够。'
        : `今天/本周的计划是：${items
            .slice(0, 5)
            .map((item) => `${item.date} ${item.activity}（${item.target_minutes} 分钟）`)
            .join('；')}。你想按这个来，还是调一下？`;
    return {
      answer,
      speech: answer,
      citations: [],
    };
  }

  if (phase === 'quiz' || phase === 'interview' || phase === 'review') {
    if (observations.quizError) {
      return { answer: observations.quizError, speech: observations.quizError, citations: [] };
    }
    if (observations.quizAttempt) return composeGroundedScore(phase, observations);
    if (observations.quizPublic) return composeGroundedQuestion(phase, observations);
    if (observations.score) return composeScore(phase, observations);
    if (observations.question) return composeQuestion(phase, observations);
    if (phase === 'review') {
      const recalled = memory.recall ?? memory.unit;
      const weak = recalled?.weak_points ?? memory.profile?.weak_points ?? [];
      const summary = memory.profile?.summary || recalled?.summary;
      const weakText = weak.length ? `你上次卡在：${weak.join('、')}。` : '';
      const answer = `${weakText}${
        summary || '我记得你上次有一个卡点，但这次没取到细节。'
      } 要不要先用一个例子把它讲清楚？`;
      return {
        answer,
        speech: answer,
        citations: [],
      };
    }
    const answer = '这个节点暂时没有题目；要不要先切回教学？';
    return { answer, speech: answer, citations: [] };
  }

  if (phase === 'check') {
    const answer =
      '你先用自己的话说一遍；我会重点看三件事：概念有没有说错、有没有漏掉关键点、能不能举一个自己的例子。';
    return {
      answer,
      speech: answer,
      citations: [],
    };
  }

  const materialHits = observations.materials ?? [];
  const coverage = observations.coverage ?? observations.retrieval?.coverage ?? 'full';

  if (phase === 'chat') {
    const fromMaterials = composeFromMaterials(materialHits, coverage, userText);
    if (fromMaterials) return fromMaterials;
    const answer =
      '我在。你可以直接问“什么是 RAG”“考考我”，或者说“看看今天的计划”。我会先查你的材料，材料没讲再告诉你。';
    return {
      answer,
      speech: answer,
      citations: [],
    };
  }

  const fromMaterials = composeFromMaterials(materialHits, coverage, userText);
  if (fromMaterials) return fromMaterials;

  const answer = '这份材料里没讲这个点，我也不想编。你可以换一个问题，或把相关材料补进知识库。';
  return {
    answer,
    speech: answer,
    citations: [],
  };
}
