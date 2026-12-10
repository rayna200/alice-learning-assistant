const PHASES = ['explain', 'check', 'quiz', 'review', 'plan', 'chat'];
const KNOWLEDGE_RE = /什么是|是什么|为什么|如何|怎么|解释|区别|原理|流程|介绍|讲讲|说说|含义|作用|优缺点|对比|选型|方案|方法|步骤|指什么/;

export function route(userText) {
  const text = userText.trim();
  if (/跳过|重复|再说一遍|停止|别说了/.test(text)) {
    return { phase: 'command', reason: 'keyword:command', needsKnowledge: false };
  }
  if (/考考我|测验|出题|做题/.test(text)) {
    return { phase: 'quiz', reason: 'keyword:quiz', needsKnowledge: false };
  }
  if (/计划|今天|本周|安排/.test(text)) {
    return { phase: 'plan', reason: 'keyword:plan', needsKnowledge: false };
  }
  if (/上次|卡住|记得|忘|复习/.test(text)) {
    return { phase: 'review', reason: 'keyword:review', needsKnowledge: false };
  }
  if (/检查|我说一遍|复述/.test(text)) {
    return { phase: 'check', reason: 'keyword:check', needsKnowledge: true };
  }
  if (KNOWLEDGE_RE.test(text)) {
    return { phase: 'explain', reason: 'keyword:explain', needsKnowledge: true };
  }
  const compact = text.replace(/\s+/gu, '');
  return {
    phase: 'chat',
    reason: 'fallback:chat',
    needsKnowledge: /[?？]/u.test(text) && compact.length >= 6,
  };
}

export function preface(phase, userText) {
  if (phase === 'explain') return '我先从你的材料里找一下，再用人话讲给你。';
  if (phase === 'review') return '我回忆一下你上次卡住的地方。';
  if (phase === 'plan') return '我看一下你的学习计划。';
  if (phase === 'quiz') return '好，我们来做个快速检查。';
  if (phase === 'check') return '好，你先说，我来听有没有漏。';
  if (phase === 'command') return '收到。';
  return '嗯，我想想怎么接你这句话。';
}

export function affectFor(phase) {
  if (phase === 'quiz' || phase === 'check') return 'curious';
  if (phase === 'review') return 'concerned';
  if (phase === 'chat') return 'happy';
  if (phase === 'command') return 'neutral';
  return 'thinking';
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
    const action = /停止|别说了/.test(userText)
      ? 'stop'
      : /重复|再说一遍/.test(userText)
        ? 'repeat'
        : 'skip';
    return {
      answer:
        action === 'stop'
          ? '好，先停在这里。'
          : action === 'repeat'
            ? '好，我再说一遍。'
            : '好，跳过这一段。',
      speech: action === 'stop' ? '好，先停在这里。' : '好。',
      citations: [],
      command: { action },
    };
  }

  if (phase === 'plan') {
    const items = observations.plan?.items ?? plan ?? [];
    return {
      answer:
        items.length === 0
          ? '今天还没有排计划。我建议先复习 Q/K/V，再读 RAG 的 2.2 节，20 分钟就够。'
          : `今天/本周的计划是：${items
              .slice(0, 5)
              .map((item) => `${item.date} ${item.activity}（${item.target_minutes} 分钟）`)
              .join('；')}。你想按这个来，还是调一下？`,
      speech: '我看了一下你的计划，先按今天这两项来，20 分钟一段。',
      citations: [],
    };
  }

  if (phase === 'review') {
    const recalled = memory.recall ?? memory.unit;
    const weak = recalled?.weak_points ?? memory.profile?.weak_points ?? [];
    const summary = memory.profile?.summary || recalled?.summary;
    const weakText = weak.length ? `你上次卡在：${weak.join('、')}。` : '';
    return {
      answer: `${weakText}${summary || '我记得你上次有一个卡点，但这次没取到细节。'} 要不要先用一个例子把它讲清楚？`,
      speech: weak.length
        ? `我记得你上次卡在${weak.join('、')}，我们先复习这个。`
        : '我先帮你回忆一下上次的内容。',
      citations: [],
    };
  }

  if (phase === 'quiz') {
    const q = observations.quiz;
    return {
      answer: q
        ? `第 1 题：${q.question}\n\n你先用自己的话说，说完我再给反馈。`
        : '这个节点暂时没有题目；我们先讲一段，再出题。',
      speech: '我们先来一道题，你用自己的话说就行。',
      citations: [],
    };
  }

  if (phase === 'check') {
    return {
      answer: '你先用自己的话说一遍；我会重点看三件事：概念有没有说错、有没有漏掉关键点、能不能举一个自己的例子。',
      speech: '你先说，我来听有没有漏。',
      citations: [],
    };
  }

  const materialHits = observations.materials ?? [];
  const coverage = observations.coverage ?? observations.retrieval?.coverage ?? 'full';

  if (phase === 'chat') {
    const fromMaterials = composeFromMaterials(materialHits, coverage, userText);
    if (fromMaterials) return fromMaterials;
    return {
      answer:
        '我在。你可以直接问“什么是 RAG”“考考我”，或者说“看看今天的计划”。我会先查你的材料，材料没讲再告诉你。',
      speech: '我在，你想先学哪一块？',
      citations: [],
    };
  }

  const fromMaterials = composeFromMaterials(materialHits, coverage, userText);
  if (fromMaterials) return fromMaterials;

  const webHits = observations.web ?? [];
  if (webHits.length > 0) {
    const first = webHits[0];
    return {
      answer: `材料里没讲这块，我先按联网结果给你一个简短回答：${first.snippet}\n\n来源：${first.title}（${first.url}）。`,
      speech: '材料里没讲，我上网查了一下，先给你一个简短版本。',
      citations: [
        {
          kind: 'web',
          title: first.title,
          url: first.url,
          source_tier: first.source_tier,
          fetched_at: first.fetched_at,
        },
      ],
    };
  }

  return {
    answer: '这份材料里没讲这个点，我也不想编。要不要我联网查，或者换一个节点？',
    speech: '这份材料里没讲，我不想编；要不要我上网查一下？',
    citations: [],
  };
}
