export const MATERIAL_CHUNKS = [
  {
    material_id: 'm-rag',
    material_title: 'RAG 与知识库',
    chapter: '第 2 章 RAG 基础',
    section: '2.2 检索增强生成',
    page: 18,
    node_id: 'context-and-rag',
    text: 'RAG 先从材料里检索相关片段，再把片段放进上下文，让模型基于片段回答，并给出引用。检索质量取决于 chunk 切分和 embedding。',
  },
  {
    material_id: 'm-rag',
    material_title: 'RAG 与知识库',
    chapter: '第 2 章 RAG 基础',
    section: '2.3 chunk 与 embedding',
    page: 22,
    node_id: 'context-and-rag',
    text: 'chunk 是材料被切分后的片段；embedding 把文本变成向量，用相似度检索。chunk 太大噪声多，太小上下文不完整。',
  },
  {
    material_id: 'm-agent',
    material_title: 'Agent 循环与记忆',
    chapter: '第 3 章 Agent 循环',
    section: '3.1 基本循环',
    page: 31,
    node_id: 'agent-loop',
    text: 'Agent 的基本循环是：定目标 → 计划 → 行动 → 观察结果 → 修正。和单次问答的区别是它会在行动后检查结果，再决定下一步。',
  },
  {
    material_id: 'm-agent',
    material_title: 'Agent 循环与记忆',
    chapter: '第 3 章 Agent 循环',
    section: '3.2 记忆',
    page: 36,
    node_id: 'memory',
    text: '短期记忆保存当前对话；长期记忆保存跨会话的摘要、偏好和薄弱点。记忆要有写入、召回和过期策略。',
  },
  {
    material_id: 'm-eval',
    material_title: '评估与护栏',
    chapter: '第 4 章 评估与护栏',
    section: '4.1 评估 Agent',
    page: 44,
    node_id: 'eval-and-guardrails',
    text: '评估 Agent 要看任务成功率、幻觉、越权、成本和延迟，并设置护栏。评估集要覆盖正常、边界和失败案例。',
  },
  {
    material_id: 'm-attention',
    material_title: 'Attention 基础',
    chapter: '第 1 章 Attention',
    section: '1.3 Q、K、V 的分工',
    page: 9,
    node_id: 'llm-basics',
    text: 'Q 是当前 token 的查询，K 是其他 token 提供的标签，V 是被加权求和的内容。注意力权重由 Q 和 K 的相似度决定。',
  },
];

export const WEB_RESULTS = [
  {
    title: 'RAG 官方文档：检索增强生成',
    url: 'https://example.com/docs/rag',
    snippet: 'RAG 将检索结果作为上下文，让模型基于外部知识回答，并返回引用。',
    source_tier: 'official',
    fetched_at: '2026-12-09T00:00:00.000Z',
  },
  {
    title: 'Agent 设计模式：Plan-Act-Observe',
    url: 'https://example.com/docs/agent-loop',
    snippet: 'Agent 循环包含计划、行动、观察和修正；步数与预算需要显式限制。',
    source_tier: 'official',
    fetched_at: '2026-12-09T00:00:00.000Z',
  },
];

export const QUIZ_FIXTURES = {
  'context-and-rag': [
    {
      question: '用你自己的话说：RAG 为什么需要检索，而不是把所有材料直接塞进上下文？',
      expected: '因为上下文有限、噪声大、成本高；检索只取相关片段。',
      keywords: ['上下文', '噪声', '成本', '相关'],
    },
    {
      question: 'chunk 切得太大或太小，分别会带来什么问题？',
      expected: '太大噪声多、检索不准；太小上下文不完整、模型接不上。',
      keywords: ['太大', '噪声', '太小', '不完整'],
    },
    {
      question: 'RAG 的回答为什么需要引用？',
      expected: '让人能核对答案来自哪段材料，降低幻觉，也方便发现检索错误。',
      keywords: ['核对', '来源', '幻觉', '检索'],
    },
  ],
  'agent-loop': [
    {
      question: 'Agent 循环里“观察结果”这一步解决什么问题？',
      expected: '它让 Agent 根据行动结果决定下一步，而不是一次性生成。',
      keywords: ['观察', '结果', '下一步', '修正'],
    },
    {
      question: 'Agent 循环和单次问答的核心区别是什么？',
      expected: 'Agent 会根据行动结果检查并修正，再决定下一步；单次问答只生成一次。',
      keywords: ['结果', '修正', '下一步', '循环'],
    },
  ],
  memory: [
    {
      question: '短期记忆和长期记忆分别保存什么？',
      expected: '短期保存当前对话；长期保存跨会话摘要、偏好和薄弱点。',
      keywords: ['当前对话', '跨会话', '摘要', '偏好', '薄弱点'],
    },
    {
      question: '记忆为什么需要过期或摘要策略？',
      expected: '避免上下文无限增长、噪声和成本；保留关键信息。',
      keywords: ['上下文', '噪声', '成本', '摘要'],
    },
  ],
};

export const INTERVIEW_FIXTURES = {
  'context-and-rag': [
    {
      question: '如果线上 RAG 回答不准，你会先排查哪几层？',
      expected: '先看检索有没有召回正确片段，再看 chunk/embedding、上下文拼接、prompt 和引用。',
      keywords: ['检索', 'chunk', 'embedding', '上下文', '引用'],
    },
    {
      question: '你会怎么向产品经理解释 RAG 的检索质量？',
      expected: '用召回率/相关性、噪声、引用可信度和回答准确率来解释，并举一个具体例子。',
      keywords: ['相关', '噪声', '引用', '准确', '例子'],
    },
  ],
  'agent-loop': [
    {
      question: '如果让你设计一个学习 Agent，你会怎么定义它的循环和停止条件？',
      expected: '目标 → 计划 → 行动 → 观察 → 修正；用预算、完成标准和用户确认来停止。',
      keywords: ['目标', '计划', '行动', '观察', '修正', '预算'],
    },
  ],
  memory: [
    {
      question: '学习 Agent 的记忆应该怎么分层？',
      expected: '短期对话、长期摘要/偏好/薄弱点，并有过期和召回策略。',
      keywords: ['对话', '摘要', '偏好', '薄弱点', '召回'],
    },
  ],
};
