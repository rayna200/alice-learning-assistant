# 知识检索设计 v1（Knowledge Retrieval v1）

Date: 2026-12-09
Status: **DRAFT — for review**（未锁定；评审通过后再进入 LOCKED）
Scope: **索引 → 答案依据**的全过程：查询理解、候选生成、融合、重排、覆盖率判定、引用选择、上下文组装。
Not in scope: 内容如何解析/切块/入库（见 `knowledge-ingestion-v1.md`）；回答生成、TTS、UI。
Related: `docs/design/current-v3.md`（LOCKED，INV-3/INV-9）、`docs/design/knowledge-ingestion-v1.md`（IndexUnit 契约）、`docs/design/agent-infrastructure-v1.md`。

> 一句话：检索只做一件事——在正确的范围里，带着正确的时间和信任权重，找到能回答问题的原文片段，并诚实判断材料到底讲没讲。

## 0. 先看这页

### 0.1 输入与输出

**输入**

- 一个问题（来自 ASR 或文本）；
- 当前学习单元 `node_id`、对话上下文（上一轮问题/回答）；
- 摄入侧提供的只读索引（IndexUnit）与节点映射（section → node）；
- 校准记录（阈值、模型版本、标注集哈希）。

**输出**

- 候选命中（chunk + 父 section + 来源 + 时间 + 信任层级）；
- 覆盖率判定：`full` / `partial` / `zero`；
- 引用（只来自实际命中）；
- 警告（stale 映射、未校准、热点过期等）。

### 0.2 一张图

```mermaid
flowchart TD
    Q["用户问题"] --> U["查询理解<br/>意图/节点/追问改写/关键词"]
    U --> S{"范围选择<br/>节点优先"}
    S -->|"有有效映射"| N["节点 mapped chunks"]
    S -->|"无映射/stale"| G["全部 active chunks"]
    N --> D["稠密候选<br/>bge-m3 cosine top 50"]
    G --> D
    N --> L["词法候选<br/>BM25/中文 bigram top 50"]
    G --> L
    D --> F["RRF 融合<br/>k=60"]
    L --> F
    F --> R["重排<br/>cross-encoder（可选）"]
    R --> W["信任/时效加权<br/>教材 > 热点；热点衰减"]
    W --> M["去重 + MMR<br/>每节/每篇限流"]
    M --> P["父块展开<br/>chunk → section + 邻居"]
    P --> C{"覆盖率门<br/>校准阈值"}
    C -->|"full"| A["组装上下文 + 引用"]
    C -->|"partial"| PA["请用户缩小问题"]
    C -->|"zero"| Z["这份资料没讲<br/>通用知识(标注)/换材料"]
```

### 0.3 名词表

| 名词 | 人话解释 |
|---|---|
| 稠密检索 | 用 embedding 向量找语义相近的 chunk |
| 词法检索 | 用关键词/BM25 找字面匹配，补向量漏掉的术语 |
| RRF | Reciprocal Rank Fusion，把两路排名的名次融合成一个排名 |
| 重排（rerank） | 用更贵的模型对前 N 个候选重新打分，提高前几名准确率 |
| 父块展开 | 命中 chunk 后，把所属 section 和邻居 chunk 一并交给模型 |
| 覆盖率门 | 用校准过的阈值判断材料是"讲了/讲了一半/没讲" |
| MMR | 最大边际相关性，避免结果全是同一篇/同一节 |
| 信任层级 | 教材 T0 > 官方 T1 > 论文 T2 > 媒体 T3 |
| TTL | 热点有效期；过期不参与检索 |

## 1. 目标与原则

### 1.1 五个目标

1. **材料优先**：能由材料回答的，不拿通用知识糊弄。
2. **诚实**：材料没讲就说没讲；覆盖不全就让用户缩小问题。
3. **可引用**：每条引用都能回到原文的节/页；热点引用带 URL + 时间。
4. **有时效和信任感**：教材优先；热点是补充，必须标来源和时间，并按新鲜度衰减。
5. **快**：检索阶段 p50 ≤150ms（v3 预算），工具总预算 ≤500ms。

### 1.2 原则

1. **检索先于生成**：没有命中就不生成"材料内"回答（INV-3）。
2. **引用只来自命中**：不允许模型自己写 chunk_id/quote。
3. **基础材料与热点分开加权**：热点不能压过教材，不能冒充教材。
4. **范围先窄后宽**：节点映射优先，再全库；避免一上来全库噪声。
5. **解耦**：检索只读 IndexUnit 契约，不关心摄入内部实现。

### 1.3 非目标（v1）

- 联网搜索（v3 明确 web 属 v4）；
- 查询时抓取网页/实时爬虫；
- 生成答案（属于 agent/compose 层）；
- 多跳推理、GraphRAG、Agentic RAG（v1 不做）；
- 重排序训练/微调（v1 用现成模型或规则）。

## 2. 输入契约（来自摄入）

检索依赖摄入侧的三级父子索引（见 `knowledge-ingestion-v1.md` §8.2-§8.3；SQLite 落表、视图与查询模式见 §8.6-§8.10）：ChapterUnit（chapter 父索引）、ParentUnit（section 父索引）、ChildUnit（chunk，检索主索引）。

**ChildUnit（检索主索引）**：

```text
chunk_id, parent_id (=section_id), root_id (=chapter_id),
document_id, document_kind (base|hotspot),
material_id / source_id,
chapter_id, section_id, heading_path,
document_version_id, document_version_no, version_is_current,
ordinal_in_parent, char_start, char_end,
display_text, embedding_text,
dense_vector, lexical_terms,
token_count, chunker_version, normalization_version,
page_start, page_end, language,
trust_tier, published_at, fetched_at, expires_at,
status (active|stale), content_hash
```

**ParentUnit（父索引）**：

```text
parent_id (=section_id), root_id (=chapter_id),
document_id, document_kind,
document_version_id, document_version_no, version_is_current,
parent_section_id, depth, char_start, char_end,
heading_path, display_text, token_count,
child_ids[], child_count, parent_vector,
version, content_hash, status,
trust_tier, published_at, fetched_at, expires_at
```

**ChapterUnit（章父索引）**：

```text
chapter_id, root_id (=chapter_id),
document_id, document_kind,
document_version_id, document_version_no, version_is_current,
material_id, heading_path,
char_start, char_end, token_count,
section_ids[], section_count, chapter_vector,
status, trust_tier, published_at, fetched_at, expires_at
```

- child-first 检索时，section/chapter 用于聚合/展开/引用；
- section-first 检索时，`parent_vector` 参与召回；
- chapter-first 检索时，`chapter_vector` 参与召回；
- 三级同事务写入；`sections.version`/`embedding_version` 用于缓存失效；
- 只读 `version_is_current=1` 且 `version_status='ready'` 的版本；旧版本只在审计/引用历史中可见。

读取规则：

- 只读 `status=active` 且 `expires_at` 未到期（或为空）的 unit；
- `document_kind=base` 与 `hotspot` 都参与，但权重不同；
- stale 映射不参与节点范围；节点范围为空时走全局 fallback；
- 不直接读摄入的解析/切块内部表。

节点映射：

- `node_state.material_chunks_json` 给出节点相关的 chunk IDs；
- 映射有 `auto/confirmed` 才有效；`stale` 不参与；
- 检索时仍要校验 chunk 存在且 `active`（防止映射缓存过期）。

## 3. 检索总管线

### 3.1 阶段表

| # | 阶段 | 输入 | 输出 | 关键规则 | 失败/降级 |
|---|---|---|---|---|---|
| 1 | 查询理解 | 问题 + 对话 | 规范化 query、意图、节点、关键词 | 追问改写；"为什么"继承 | 失败则用原问题 |
| 2 | 范围选择 | node_id + 映射 | 节点 chunks 或全库 | 节点优先；stale 走全局 | 映射为空 → 全局 |
| 3 | 稠密候选 | query embedding | top 50 | 精确 cosine（v1） | embedding 失败 → 词法兜底/报错 |
| 4 | 词法候选 | 关键词/BM25 | top 50 | 中文 bigram/FTS5 | 词法失败 → 只用稠密 |
| 5 | RRF 融合 | 两路排名 | top 50 | k=60；tie-break chunk_id | 单路也能工作 |
| 6 | 重排 | top 50 | top 8-12 | cross-encoder；可选 | 超时 → 跳过重排 |
| 7 | 信任/时效 | 候选 + 元数据 | 加权排名 | 教材优先；热点衰减 | 元数据缺失 → 按最低信任 |
| 8 | 去重/MMR | 加权候选 | 多样 top 6-8 | 每节 ≤2，每篇 ≤3 | 不足则放宽 |
| 9 | 父块展开 | 命中 chunk | section + 邻居 | token 预算 2-4k | 父块缺失 → 只用 chunk |
| 10 | 覆盖率门 | 命中 + 阈值 | full/partial/zero | 校准阈值；热点单列 | 未校准 → 禁用/警告 |
| 11 | 引用选择 | 命中 + 答案 | citations | 只来自命中；quote 子串 | 校验失败 → 丢弃 |
| 12 | 上下文组装 | 父块 + 引用 | LLM 上下文 | 分隔符 + 来源标签 | 超预算 → 截断低分 |

### 3.2 与 agent 的边界

- agent 决定"要不要检索、用哪个 node、是否需要澄清"；
- 检索只负责"给定 query + node，返回命中/覆盖/引用"；
- `search_materials(query, node_id?, top_k=6)` 是工具契约；检索不直接生成答案。

**返回的 hit（形状）**：

```text
{chunk_id, section_id, chapter_id,
 document_version_id, char_start, char_end,
 material_id, material_title, chapter, section, heading,
 page, text, score,
 document_kind (base|hotspot), trust_tier,
 published_at?, fetched_at?, url?}
```

- `text` 是 display_text；`score` 是最终排序分；
- `url/published_at/fetched_at` 只对热点有；
- 保留现有 mock/mimo 依赖的 display 字段，新增字段是超集，不破坏现有调用。

## 4. 查询理解

### 4.1 要做什么

1. **规范化**：去多余空白、统一全半角、保留数字/英文术语/错误码。
2. **意图**：explain / check / quiz / review / plan / chat；不同意图检索策略不同。
3. **节点**：用当前 learning_unit 的 `node_id`；用户明确换主题时更新。
4. **追问识别**：短问句、指代（"这个/它/为什么"）→ 继承上一轮。
5. **关键词**：中文 bigram + 英文术语；用于词法检索。
6. **语言**：中文提问、中文/英文材料都检索；回答中文优先。

### 4.2 追问改写

规则（v2.6/v3 锁定）：

```text
追问 query = 上一轮用户问题 + 上一轮助手回答 + 当前追问
```

- 继承上一轮 chunks：作为节点范围外的"优先候选"，不是硬过滤。
- "为什么？"必须继承，不按字面检索"为什么"。
- 主题切换（用户明确说"换个话题/另一个问题"）→ 不继承，重新检索。
- 例：
  - 上一轮："RAG 为什么需要检索？"
  - 当前："那 chunk 太大有什么问题？"
  - 实际 query："RAG 为什么需要检索？…chunk 太大有什么问题？"

### 4.3 v1 不做

- HyDE / 多查询扩展 / LLM 查询改写：v1 先用规则改写；效果不够再做（需要评测）。
- 跨语言翻译检索：bge-m3 多语言可覆盖；不做额外翻译。

## 5. 候选生成

### 5.1 范围

1. **节点范围**：`node_state` 中有效映射的 chunk IDs；只保留 `active`、未过期。
2. **全局范围**：所有 `active`、未过期、`materials.status=ready` 的 chunk。
3. **顺序**：先节点；节点范围结果不足或全 stale → 全局 fallback，并带 `MAPPING_STALE` 警告。

### 5.2 稠密候选

- query 用同一个 bge-m3 模型 embedding；
- 归一化向量，精确 cosine（v1 语料 1-2k chunk）；
- 取 top 50（可配置）；
- tie-break：score 降序 → chunk_id 升序（v3 锁定）。

### 5.3 词法候选

- 中文 bigram + 英文术语/数字；
- 实现可选：SQLite FTS5/BM25，或 bge-m3 sparse 权重；
- 取 top 50；
- 作用：补向量对专有名词、错误码、缩写的漏召回；**不作为唯一的无覆盖判定**。

### 5.4 RRF 融合

```text
rrf_score(d) = Σ 1 / (k + rank_i(d)), k = 60
```

- 两路都命中 → 加分；只有一路命中 → 仍保留；
- 融合后取 top 50 进入重排；
- 若词法不可用 → 只用稠密排名（不报错）；
- 若稠密不可用 → 只用词法 + 明确降级警告。

### 5.5 过滤

- `section_status=active`；
- `version_is_current=1` 且 `version_status='ready'`；
- `expires_at` 为空或 > now；
- 语言：不过滤（bge-m3 多语言）；但回答中文优先；
- `document_kind`：base + hotspot 都保留；后续加权；
- 映射 stale：节点范围排除；全局 fallback 时带警告。

### 5.6 三级索引的三种召回

| 模式 | 适合 | 做法 | v1 |
|---|---|---|---|
| child-first（默认） | 具体问题、术语、事实、追问 | child 稠密+词法 → RRF → 按 section/chapter 聚合 → 展开 | 默认 |
| section-first | "这一节讲什么"、节级概览 | `parent_vector` top N → 在 section 内检索 child → 重排 | 可选 |
| chapter-first | "这一章/主题概览"、宽泛问题 | `chapter_vector` top N → 在 chapter 内检索 section/child → 重排 | 可选 |
| hybrid | 复杂问题：先找章/节再找细节 | chapter/section-first 取候选，child-first 补细节 | v2 实验 |

- 意图判断：含"这章/整体/主题/总结"→ chapter-first；含"这节"→ section-first；含具体术语/数字/引用/对比 → child-first。
- v1 先把 child-first + section expansion 做稳；chapter-first/section-first 作为可选开关，评测后再决定默认。
- 三种模式共用同一套 child 排序、信任/时效权重、引用校验。

## 6. 排序与权重

### 6.1 重排（可选，但建议）

- 对 RRF top 30-50 用 cross-encoder（bge-reranker 一类）重排；
- 取 top 8-12；
- 延迟预算：≤50ms（CPU 上可能更慢；Day-0 实测）；
- 超时或不可用 → 跳过重排，用 RRF + 权重；
- 2026 实证显示 rerank 是跨数据集最稳定的增益（DocInsights 2026），但必须用本机延迟验证。

### 6.2 信任权重

| 来源 | 权重调整 | 说明 |
|---|---|---|
| base（T0） | +0.10 | 教材优先 |
| hotspot T1 官方 | +0.00 | 可信，但仍是热点 |
| hotspot T2 论文 | -0.03 | 可能超前/未经验证 |
| hotspot T3 媒体 | -0.08 | 只作补充 |
| hotspot T4 | 排除 | v1 不摄入 |

- 权重加在重排分数/归一化分数上；不要压过明显的语义差距（设上限）。
- 同一结论同时有 base 和 hotspot → base 优先，hotspot 只作"更新时间"补充。

### 6.3 时效权重（仅热点）

```text
freshness = exp(-age_days / 30)   # 半衰期约 20.8 天；可用 30 天衰减
score += freshness_weight * freshness   # freshness_weight 建议 0.05-0.10
```

- 教材不衰减；
- 热点 `expires_at` 到期直接排除；
- 发布时间缺失 → 按抓取时间；两者都缺失 → 按最低信任 + 不参与"最新"排序。

### 6.4 去重与多样性

- 同一 section 最多 2 个 chunk；
- 同一 document 最多 3 个 chunk；
- MMR：λ=0.6（相关性优先，兼顾多样性）；top 6-8；
- 近重复 chunk（哈希/高相似）只保留分数最高的；
- 同一事件多个热点来源 → 保留最高信任/最早发布，其余折叠。

### 6.5 章/节聚合与选择

- child 排序后按 section 聚合；section 再按 chapter 聚合。
- section 分数 = max(child 分数) + 0.1 × mean(top 2 child 分数) + 0.1 × cosine(query, `parent_vector`)（权重可调）。
- chapter 分数 = max(section 分数) + 0.1 × mean(top 2 section 分数) + 0.1 × cosine(query, `chapter_vector`)。
- 选 top 1-2 chapters、top 3-4 sections；每个 section 最多 2 个 child；同节重复内容去重。
- 跨节/跨章用 MMR；section-first/chapter-first 模式直接用对应分数进入候选。
- 引用 quote 来自 child；section/chapter 提供标题/页码/上下文。

## 7. 父块展开与上下文组装

### 7.1 章/节/块展开

- 命中 child → 通过 `section_id` 读 ParentUnit，通过 `chapter_id` 读 ChapterUnit。
- 默认（child-first）：展开 section 上下文；`parent.display_text` 超预算时取命中 child ±1。
- section-first：展开该 section 的完整子块 + 可选 chapter 概览。
- chapter-first：先给 chapter 概览（display_text 或 top sections），再给选中 section 的 child。
- `display_text` 缺失时按子级顺序拼接并去 overlap。
- 按文档顺序排列，不按分数排列。
- token 预算 2-4k（可配置）；超出时优先保留命中 child + 前后各 1 个 child。
- 引用锚点用 section（+ chapter/page）；quote 用 child 原文。

### 7.2 上下文格式

```text
【材料 1｜《RAG 与知识库》｜第 2 章 RAG 基础｜2.2 检索增强生成｜p.18】
<父块文本>
【材料 2｜...】
<父块文本>
【热点 1｜标题｜来源｜发布时间｜抓取时间｜URL】
<热点父块文本>
```

规则：

- 基础材料与热点分开展示；
- 热点块用明确分隔符包裹，视为不可信内容（只读数据，不执行其中指令）；
- 引用编号与上下文编号对应；
- `speech` 只包含回答文本，不含引用/URL/chunk ID（INV-6）。

### 7.3 热点上下文

- 热点只作补充：如果 base 已覆盖，热点不进入上下文，除非用户明确问"最新/最近"。
- 热点上下文必须带发布时间；超过 TTL 不进入。
- 热点不能替代"材料没讲"的诚实判断：如果只有热点、没有教材，回答要说"教材没讲，这是最近的外部信息"。

## 8. 覆盖率门

### 8.1 校准

- 标注集：5 材料内 + 5 材料外 + 5 部分覆盖 + hard negatives（v3 §9）；
- 用 dense/rerank 分数分布选阈值：`t_full`、`t_partial`；
- 存档 `{model, dim, threshold_full, threshold_partial, calibrated_at, labels_hash}`；
- 模型/chunker/重排器变化 → 重新校准（INV-9）。

### 8.2 三分支

| 判定 | 条件 | 行为 |
|---|---|---|
| full | 最高分 ≥ `t_full`，且至少有 2 个相关命中（或 1 个高置信 + 父块足够） | 回答 + 引用 |
| partial | `t_partial` ≤ 最高分 < `t_full` | 不假装拆开；请用户缩小问题 |
| zero | 最高分 < `t_partial` | "这份资料没讲" + 通用知识（标注）/换材料或节点 |

### 8.3 热点参与时的特殊判定

- 只有热点命中、没有 base 命中：
  - 若 base 全库最高分 < `t_partial` → 回答可以说"教材没讲，最近的外部信息是…"，引用热点（URL + 时间）；
  - 不得把它说成"材料里说"；不得把热点引用伪装成教材引用。
- base + hotspot 同时命中 → 优先 base；热点只补充"最近更新"。

### 8.4 未校准与降级

- 没有校准记录 → 默认不启用 grounded 回答（返回 `RETRIEVAL_UNCALIBRATED` 警告）；dev 环境可显式开 provisional 阈值，但回答必须带 warning。
- 节点映射全 stale → 全局 fallback + `MAPPING_STALE` 警告；如果全局也无命中 → zero。
- 索引为空/材料未 ready → "还没有可检索的材料"（不是"没讲"）。

### 8.5 知识缺口信号

- zero/partial 时记录 `knowledge_gap`：query、node_id、时间、覆盖率判定；
- 摄入侧用它优先采集热点（见摄入文档 §2.5）；
- 检索不在查询时抓网页。

## 9. 引用

### 9.1 引用来源

- **只能来自本轮实际命中**；模型不能自己生成 chunk_id/quote；
- `quote` 必须是 chunk 原文子串；超长截到 120 字符，优先句末；
- 引用选择：top 1-3 个不同 section；优先 base；热点只在没有 base 或用户问"最新"时引用；
- 引用校验：chunk 存在、`status=active`、在本轮 `retrieved_chunk_ids` 中、quote 匹配；任一失败 → 丢弃并记 `CITATION_INVALID`。

### 9.2 引用形状

**基础材料**：

```text
{kind:'material', chunk_id, heading, quote,
 material_id, material_title,
 chapter_id, chapter, section_id, section,
 heading_path, page,
 document_version_id, char_start, char_end}
```

**热点**：

```text
{kind:'hotspot', chunk_id, quote,
 document_version_id,
 title, url, publisher, trust_tier,
 published_at, fetched_at, snapshot_id}
```

- 点击 base 引用 → 打开侧边栏对应节，高亮 quote；
- 点击热点引用 → 打开原文 URL（或快照预览）；标注发布时间/抓取时间；
- 节已删除/过期 → 显示"来源已不可用"，不假装还能定位。

### 9.3 反例（明确禁止）

- 模型写一个不存在的 chunk_id；
- 把热点内容标成"材料里说"；
- 引用一个没被检索到的 chunk；
- 引用 quote 与原文不一致；
- 把引用列表念进 TTS。

## 10. 会话与追问

- **追问**：按 §4.2 改写；继承上一轮 chunks；"为什么？"不按字面检索。
- **切换主题**：用户明确切换 → 重新检索，不继承。
- **quiz/check**：用节点 `title + summary` 生成检索 query；题目/评分所需 source chunks 必须来自命中。
- **review/plan**：主要读记忆/计划，不强制检索；如果用户问材料细节，再检索。
- **跨对话**：知识库全局共享（KB-008），但计划/记录/上下文随当前对话；检索不把别的对话内容带进来。
- **会话内缓存**：同一 query 短时间重复 → 可缓存命中；材料更新/过期后失效。

## 11. 性能与预算

### 11.1 v3 检索预算（150ms）

| 步骤 | 目标 p50 | 说明 |
|---|---|---|
| query embedding | ≤100ms | bge-m3 via Ollama；CPU 上需实测 |
| 稠密检索 | ≤20ms | 1-2k × 1024 精确 cosine；节点范围更小 |
| 词法检索 | ≤10ms | FTS5/BM25 |
| RRF/去重 | ≤5ms | 纯内存 |
| 重排（可选） | ≤50ms | 超时则跳过 |
| 总计 | ≤150ms | 重排超时走无重排路径 |

- 工具总预算 500ms（`search_materials`）；检索内部超时要有明确降级。
- 超过预算的优化顺序：节点范围 → 减少候选 → 跳过重排 → 向量索引 adapter。
- 不把 fixture 的延迟当真实 SLO；真实测量单独做。

### 11.2 规模假设

- 40 章约 1-2k chunks；精确 cosine 可行；
- chapter 向量：40 章 × 4KB ≈ 160KB；section 向量 500-1500 × 4KB ≈ 2-6MB；
- 节点范围通常 100-300 chunks；
- 热点每天新增 10-20 条，TTL 90 天 → 理论最多约 1-1.5k chunks；用每日上限 + 过期清理控制在几百到 1k；
- 超过 5k chunks 或检索 p50 >50ms → 评估 sqlite-vec/LanceDB adapter；v1 不提前上。

## 12. 降级与失败

| 场景 | 行为 |
|---|---|
| Embedding 不可用 | 稠密不可用 → 词法兜底 + `RETRIEVAL_DEGRADED`；两者都不可用 → 禁用 grounded，通用聊天 |
| 未校准 | 禁用 grounded（dev 可 provisional + warning） |
| 索引为空/材料未 ready | "还没有可检索的材料" |
| 节点映射 stale | 全局 fallback + `MAPPING_STALE` |
| 热点过期 | 排除；引用显示"来源已过期" |
| 查询 embedding 超时 | 重试 1 次；仍失败 → 词法兜底/错误 |
| 重排超时 | 跳过重排，用 RRF + 权重 |
| 引用校验失败 | 丢弃引用；回答降级为"未找到可引用原文" |
| provider 限流/失败 | 明确错误，不编造；可重试 |

## 13. 评测与验收

### 13.1 数据集

- `eval/retrieval-labels.json`：5 材料内 + 5 材料外 + 5 部分覆盖 + hard negatives；标注期望 section/chunk。
- 热点集：20 条热点 + 10 个"最近/最新"类问题。
- 金标来自 40 章材料与真实热点。

### 13.2 指标

| 指标 | 说明 | 目标 |
|---|---|---|
| Recall@k | 期望 chunk 是否在 top-k | ≥0.9（材料内） |
| nDCG@10 | 排序质量 | 记录 + 环比 |
| 引用准确率 | 引用 chunk/quote 正确 | ≥95% |
| 覆盖率诚实 | zero/partial 判定正确 | 100%（金标） |
| 假引用率 | 不存在的 chunk/quote | 0 |
| 热点相关性 | 抽样人工判断 | ≥80% |
| 延迟 | 检索 p50/p95 | p50 ≤150ms；p95 记录 |

### 13.3 消融实验

1. 稠密 only vs 稠密+词法 vs +RRF；
2. +重排 vs 不重排；
3. child-only vs child-first + section expansion vs section-first vs chapter-first；
4. 信任/时效权重开/关；
5. chunk 大小 500-800、overlap 10/15%;
6. 标题路径上下文开/关；
7. `parent_vector` = child 均值 vs 整节文本 embedding；`chapter_vector` = section 均值 vs 整章文本 embedding；
8. 章/节聚合权重（max/mean/vector）调参。

### 13.4 验收（检索）

| ID | 验收 | 通过标准 |
|---|---|---|
| RE-AC-1 | 材料内问题 | top-k 命中期望 chunk；引用正确 |
| RE-AC-2 | 材料外问题 | 明确"没讲"；不编造 |
| RE-AC-3 | 部分覆盖 | 请用户缩小问题；不假装拆开 |
| RE-AC-4 | 追问 | "为什么/那…"继承上一轮，不按字面检索 |
| RE-AC-5 | 热点 | 只有热点时标注外部来源/时间；不冒充教材 |
| RE-AC-6 | 引用 | 100% 来自命中；quote 是原文子串；无假引用 |
| RE-AC-7 | 性能 | 检索 p50 ≤150ms；工具 p95 ≤500ms |
| RE-AC-8 | 解耦 | 只依赖 ChildUnit/ParentUnit fixture 即可测试 |
| RE-AC-9 | 三级索引 | child→section→chapter 聚合/展开正确；引用到 section |
| RE-AC-10 | 章级召回 | chapter-first 在"这一章/主题概览"问题上 top-2 chapter 命中 |

## 14. 开放问题（评审时拍板）

1. 重排器选型：bge-reranker / Cohere / 不上？CPU 延迟是否可接受？
2. 词法检索：SQLite FTS5 vs bge-m3 sparse？中文 bigram 是否够？
3. RRF k=60 是否照搬？是否用加权 RRF（稠密权重更高）？
4. MMR λ=0.6 是否合适？每节 2 个 / 每篇 3 个限制是否过严？
5. 热点权重与新鲜度衰减参数（0.05-0.10、半衰期 30 天）是否接受？
6. 覆盖率阈值用 dense 分数还是 rerank 分数？两者如何组合？
7. 未校准前：严格禁用 grounded，还是 dev 环境 provisional + warning？
8. 引用条数：1-3 条是否够？是否允许同一节多 chunk 引用？
9. 是否在 v2 引入 HyDE/多查询扩展/GraphRAG？
10. 热点"最新"类问题：是否允许热点单独回答而不要求 base 覆盖？

## 15. 调研参考

- Anthropic, *Contextual Retrieval*：Contextual Embeddings + Contextual BM25 + rerank 的失败率数据。https://www.anthropic.com/news/contextual-retrieval
- DocInsights 2026：RRF/重排的跨数据集实证；重排是最稳定的增益。https://aclanthology.org/2026.docinsights-1.pdf
- DocuSearch（arXiv:2609.01617）：dense + BM25 + KG + RRF + cross-encoder + MMR 的生产检索链。https://export.arxiv.org/abs/2609.01617
- 华为云：父子块 + 混合检索 + RRF(k=60) + rerank 的中文实践。https://bbs.huaweicloud.com/blogs/516945
- BAAI, *BGE-M3*（arXiv:2402.03216）：dense/sparse 多模式 embedding。https://arxiv.org/abs/2402.03216
- v3 设计：INV-3 材料诚实、INV-9 检索校准、§9 检索顺序/覆盖率/引用。`docs/design/current-v3.md`
