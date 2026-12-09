const PHASES = ['explain', 'check', 'quiz', 'review', 'plan', 'chat'];

export function route(userText) {
  const text = userText.trim();
  if (/跳过|重复|再说一遍|停止|别说了/.test(text)) return { phase: 'command', reason: 'keyword:command' };
  if (/考考我|测验|出题|做题/.test(text)) return { phase: 'quiz', reason: 'keyword:quiz' };
  if (/计划|今天|本周|安排/.test(text)) return { phase: 'plan', reason: 'keyword:plan' };
  if (/上次|卡住|记得|忘|复习/.test(text)) return { phase: 'review', reason: 'keyword:review' };
  if (/检查|我说一遍|复述/.test(text)) return { phase: 'check', reason: 'keyword:check' };
  if (/什么是|为什么|怎么|解释|区别|原理/.test(text)) return { phase: 'explain', reason: 'keyword:explain' };
  return { phase: 'chat', reason: 'fallback:chat' };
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

  if (phase === 'chat') {
    return {
      answer:
        '我在。你可以直接问“什么是 RAG”“考考我”，或者说“看看今天的计划”。我会先查你的材料，材料没讲再告诉你。',
      speech: '我在，你想先学哪一块？',
      citations: [],
    };
  }

  const materialHits = observations.materials ?? [];
  if (materialHits.length > 0) {
    const first = materialHits[0];
    const answer = `用人话说：${first.text}\n\n这条来自《${first.material_title}》${first.chapter} · ${first.section}。`;
    const cites = materialHits.slice(0, 3).map((hit) => ({
      material_id: hit.material_id,
      material_title: hit.material_title,
      chapter: hit.chapter,
      section: hit.section,
      page: hit.page,
      quote: hit.text.slice(0, 80),
    }));
    return {
      answer,
      speech: '我先按你材料里的说法讲，再补一个例子。',
      citations: cites,
    };
  }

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
