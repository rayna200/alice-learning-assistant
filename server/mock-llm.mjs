const PHASES = ['explain', 'check', 'quiz', 'review', 'plan', 'chat'];
const KNOWLEDGE_RE = /什么是|是什么|为什么|如何|怎么|解释|区别|原理|流程|介绍|讲讲|说说|含义|作用|优缺点|对比|选型|方案|方法|步骤|指什么/;

export function route(userText) {
  const text = userText.trim();
  if (/跳过|换一题|下一题|重复|再说一遍|停止|别说了/.test(text)) {
    return { phase: 'command', reason: 'keyword:command', needsKnowledge: false, startAssessment: false };
  }
  if (/开始模拟面试|开始面试|模拟面试/.test(text)) {
    return { phase: 'interview', reason: 'keyword:start:interview', needsKnowledge: false, startAssessment: true };
  }
  if (/开始复习/.test(text)) {
    return { phase: 'review', reason: 'keyword:start:review', needsKnowledge: false, startAssessment: true };
  }
  if (/考考我|测验|出题|做题/.test(text)) {
    return { phase: 'quiz', reason: 'keyword:quiz', needsKnowledge: false, startAssessment: true };
  }
  if (/计划|今天|本周|安排/.test(text)) {
    return { phase: 'plan', reason: 'keyword:plan', needsKnowledge: false, startAssessment: false };
  }
  if (/上次|卡住|记得|忘|复习/.test(text)) {
    return { phase: 'review', reason: 'keyword:review', needsKnowledge: false, startAssessment: false };
  }
  if (/检查|我说一遍|复述/.test(text)) {
    return { phase: 'check', reason: 'keyword:check', needsKnowledge: true, startAssessment: false };
  }
  if (KNOWLEDGE_RE.test(text)) {
    return { phase: 'explain', reason: 'keyword:explain', needsKnowledge: true, startAssessment: false };
  }
  const compact = text.replace(/\s+/gu, '');
  return {
    phase: 'chat',
    reason: 'fallback:chat',
    needsKnowledge: /[?？]/u.test(text) && compact.length >= 6,
    startAssessment: false,
  };
}

export function preface(phase, userText, options = {}) {
  const scoring = Boolean(options.scoring);
  if (phase === 'quiz') return scoring ? '我们看看你刚才的回答。' : '好，我们来做个快速检查。';
  if (phase === 'interview') return scoring ? '谢谢你的回答，我来给反馈。' : '我来扮演面试官，先问一个问题。';
  if (phase === 'review') return scoring ? '我们看看这次复习的效果。' : '我们先复习上次卡住的地方。';
  if (phase === 'explain') return '我先从你的材料里找一下，再用人话讲给你。';
  if (phase === 'check') return '好，你先说，我来听有没有漏。';
  if (phase === 'command') return '收到。';
  if (phase === 'plan') return '我看一下你的学习计划。';
  return '嗯，我想想怎么接你这句话。';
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
