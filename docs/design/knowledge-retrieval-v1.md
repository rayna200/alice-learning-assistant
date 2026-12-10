# 知识检索设计 v1（Knowledge Retrieval v1）

Date: 2026-12-09
Status: **v1 已实现（2026-12-09；coverage 待校准）**
Scope: SQLite 索引 → 回答依据：查询、候选、排序、覆盖率、引用、上下文。
Not in scope: 内容解析/切块/入库（见 `knowledge-ingestion-v1.md`）；回答生成、TTS、UI。
Related: `docs/design/current-v3.md`（INV-3/INV-9）、`docs/design/knowledge-ingestion-v1.md`（L0-L5、三级视图）、`server/kb/`（已实现 md 入库）。

> 一句话：`search_materials` 从 fixtures 切到 SQLite 当前版本，用 **dense + FTS + RRF** 找回真实 chunk，展开 section 作为上下文，用真实引用回答；材料没讲就明确说没讲。

## 0. v1 范围（先看这张表）

| 能力 | v1 | 说明 |
|---|---|---|
| SQLite 当前版本检索 | ✅ | 只读 `document_versions.is_current=1`、`materials.status='ready'`、`sections.status='active'` |
| child-first（chunk 召回） | ✅ | 默认模式 |
| section 展开 | ✅ | chunk → section 父块，引用到节 |
| dense + FTS5 + RRF | ✅ | bge-m3 cosine + 词法 bigram，RRF(k=60) |
| 覆盖率门 | ✅（临时阈值） | 返回 `RETRIEVAL_UNCALIBRATED` warning；5/5/5 校准后续 |
| 真实引用 | ✅ | 只来自本轮命中，quote 是原文子串 |
| `node_id` fallback | ✅ | 无有效映射 → 全库 + `MAPPING_ABSENT` |
| 移除 web fixtures 兜底 | ✅ | explain/check 不再调 `search_web` |
| rerank | ❌ 后续 | 先测 dense+FTS 的真实召回 |
| section-first / chapter-first | ❌ 后续 | 三级向量已存，检索模式下一刀再开 |
| 节点映射生成/复核 | ❌ 后续 | `node_mappings` 目前为空 |
| 热点 / PDF / 联网 | ❌ 后续 | 入库侧也尚未接 |

**实现状态（2026-12-10）**：`search_materials` 已切到 SQLite；dense + FTS5 + RRF、child-first + section 展开、coverage、引用、node fallback、移除 web 兜底均已实现。v1.1 增加“章=collection，可含多个 md/html/pptx 文档”，检索命中带 `collection_title + material_title`。`npm test` 15/15；真实 bge-m3 评测见 §13.2。coverage 阈值仍是临时值，未宣称 calibrated。

## 1. 目标与边界

### 1.1 目标

1. **材料优先**：能由材料回答的，不拿通用知识糊弄。
2. **诚实**：材料没讲就说没讲；部分覆盖就让用户缩小问题。
3. **可引用**：引用只来自实际命中；quote 是原文子串。
4. **快**：检索阶段 p50 ≤150ms；`search_materials` p95 ≤500ms。
5. **简单**：v1 只有一种召回主路径（child-first），不做未验证的 rerank/多模式。

### 1.2 非目标（v1）

- cross-encoder / LLM rerank；
- section-first / chapter-first 检索；
- 节点映射自动接受/复核队列；
- 热点/外部信息检索；
- 联网搜索（v3 明确 web 属 v4）；
- 生成答案（属于 agent/compose 层）。

## 2. 输入契约（来自入库）

检索只读 SQLite 的三级视图；不直接读解析/切块内部表。

**ChildUnit（检索主索引）**：`chunk_id`、`parent_id(section_id)`、`chapter_id`、`document_version_id`、`collection_id/collection_title`、`heading_path`、`char_start/end`、`display_text`、`dense_vector`、`lexical_terms`、`token_count`、`trust_tier`、`published_at/fetched_at/expires_at`、`section_status/material_status`。

**ParentUnit（节父块）**：`section_id`、`chapter_id`、`document_version_id`、`heading_path`、`display_text`、`token_count`、`child_count`、`parent_vector`、`section_status`。

**ChapterUnit（章父块）**：`chapter_id`、`document_version_id`、`heading_path`、`display_text`、`section_count`、`chapter_vector`。

读取规则：
- 只读 `version_is_current=1` 且 `version_status='ready'`；
- 只读 `material_status='ready'`（base）、`section_status='active'`；
- 只读 active `embedding_version`（`index_state`）；
- 热点/过期材料不参与 v1；
- `node_mappings` 无有效映射时走全库 fallback，带 `MAPPING_ABSENT` warning。

## 3. 检索总管线

```mermaid
flowchart TD
    Q["用户问题"] --> U["查询理解<br/>追问改写 / 节点 / 关键词"]
    U --> E["query embedding<br/>bge-m3 1024d"]
    E --> D["dense 候选<br/>exact cosine top 50"]
    U --> L["FTS5 词法候选<br/>中文 bigram top 50"]
    D --> F["RRF 融合<br/>k=60"]
    L --> F
    F --> G["按 section 聚合<br/>每节最多 2 个 chunk"]
    G --> X["section 展开<br/>父块 + 命中 chunk"]
    X --> C{"覆盖率门<br/>临时阈值"}
    C -->|"full"| A["回答 + citations"]
    C -->|"partial"| P["请用户缩小问题"]
    C -->|"zero"| Z["这份资料没讲<br/>通用知识(标注) / 换材料"]
```

阶段表：

| # | 阶段 | 输入 | 输出 | 规则 |
|---|---|---|---|---|
| 1 | 查询理解 | 问题 + 对话 | 规范化 query、关键词、node | 追问继承；不改写事实 |
| 2 | query embedding | query | 1024d 向量 | Ollama bge-m3 |
| 3 | dense 候选 | 向量 | top 50 | 当前版本、base、active |
| 4 | FTS 候选 | 关键词 | top 50 | FTS5 bigram；只做召回，不单独判无覆盖 |
| 5 | RRF | 两路排名 | top 50 | k=60；tie-break chunk_id |
| 6 | section 聚合 | 候选 | 按节分组 | 每节最多 2 个；top 3-4 节 |
| 7 | section 展开 | 命中 chunk | 父块上下文 | token 预算 2-4k |
| 8 | 覆盖率门 | top dense 分数 | full/partial/zero | 临时阈值 + uncalibrated warning |
| 9 | 引用 | 命中 + 答案 | citations | 只来自命中；quote 子串 |

## 4. 查询理解

1. 规范化：去多余空白、统一全半角、保留数字/英文术语。
2. 追问：`query = 上一轮用户问题 + 上一轮助手回答 + 当前追问`；继承上一轮 chunks。
3. "为什么？"必须继承，不按字面检索"为什么"。
4. 主题切换（"换个话题"）不继承，重新检索。
5. `node_id`：有有效映射才做节点范围；否则全库 + `MAPPING_ABSENT`。
6. 关键词：中文 bigram + 英文/数字 token（复用入库的 `buildTerms`）。
7. v1 不做 HyDE / 多查询扩展 / LLM 查询改写。

## 5. 候选生成

### 5.1 范围

- 当前 `document_versions.is_current=1`；
- `materials.kind='base'` 且 `status='ready'`；
- `sections.status='active'`；
- `chunk_embeddings.status='active'` 且 `embedding_version = index_state.active_embedding_version`；
- 节点范围：`node_mappings` 有 `auto/confirmed` 且 section active；否则全库。

### 5.2 dense 候选

- query 用 bge-m3 embedding（Ollama），L2 归一化；
- 当前版本 1-2k chunk 做精确 cosine；
- top 50；tie-break `chunk_id` 升序。

### 5.3 FTS 候选

- 关键词复用 `buildTerms(query)`：中文 bigram + 英文/数字 token；
- FTS5 `MATCH`，用 `OR` 连接 terms；
- top 50；只用于召回和重排，不作为唯一无覆盖判定。

### 5.4 RRF 融合

```text
rrf_score(d) = Σ 1 / (k + rank_i(d)), k = 60
```

- 两路都命中加分；单路命中仍保留；
- 融合后 top 50 进入 section 聚合；
- 词法不可用 → 只用 dense；dense 不可用 → 词法 + `RETRIEVAL_DEGRADED`。

## 6. 排序、聚合与去重

- v1 **不做 rerank**；用 RRF + 简单权重。
- 权重：base +0.10；热点 v1 不参与；发布时间/expiry 只做过滤。
- child 按 `section_id` 聚合：
  - section 分数 = max(child 分数) + 0.1 × mean(top 2 child 分数)；
  - 选 top 3-4 sections；每节最多 2 个 chunk；
  - 同节重复内容去重；跨节用 MMR（λ=0.6，可选；v1 默认简单去重）。
- `chapter_vector`/`parent_vector` 已存，但 v1 不用于排序；留给后续 section-first/chapter-first。

## 7. 展开与上下文

- 命中 chunk → 通过 `section_id` 读 ParentUnit；
- 默认父块展开：用 section 的 `display_text`；超预算时取命中 chunk ±1；
- 按文档顺序排列；
- token 预算 2-4k；超出时优先保留命中 chunk + 前后各 1 个 child；
- 引用锚点用 section（+ page）；quote 用 child 原文。

上下文格式：

```text
【材料｜《RAG 与知识库》｜第 2 章｜2.2 检索增强生成｜p.18】
<section 文本>
```

- `speech` 只含回答文本，不含引用/URL/chunk ID（INV-6）。

## 8. 覆盖率门

### 8.1 v1 临时策略

- 还没建 5/5/5 标注集，无法按 INV-9 宣称 calibrated。
- v1 用 `calibrations` 表读取阈值；没有记录时用临时阈值，并在结果里带：
  - `warning: RETRIEVAL_UNCALIBRATED`
- 临时阈值是配置项，不作为验收结论；补标注集后写入 `{model,dim,threshold_full,threshold_partial,labels_hash}`。

### 8.2 三分支

| 判定 | 条件 | 行为 |
|---|---|---|
| full | top1 dense ≥ `t_full`，且至少 2 个相关命中（或 1 个高置信 + 父块足够） | 回答 + 引用 |
| partial | `t_partial` ≤ top1 < `t_full` | 请用户缩小问题，不假装拆开 |
| zero | top1 < `t_partial` | "这份资料没讲" + 通用知识（标注）/ 换材料 |

### 8.3 无 web

- v1 不调用 `search_web`；zero coverage 只给通用知识（明确标注）或换材料/节点。
- `agent.mjs` 的 explain/check 移除 `search_web` fixtures 兜底。

### 8.4 特殊状态

- 没有任何 ready 材料 → "还没有可检索的材料"（不是"没讲"）。
- 未校准 → full/partial/zero 仍返回，但带 `RETRIEVAL_UNCALIBRATED`；验收时不把它当 calibrated。
- 节点映射缺失 → 全库 + `MAPPING_ABSENT`。
- embedding 不可用 → 词法兜底 + `RETRIEVAL_DEGRADED`；两者都不可用 → 诚实报错。

## 9. 引用

- 只来自本轮实际命中；模型不能自己生成 chunk_id/quote。
- `quote` 是 chunk 原文子串；超长截到 120 字符，优先句末。
- 选 top 1-3 个不同 section；优先 base。
- 校验：chunk 存在、active、在本轮 `retrieved_chunk_ids` 中、quote 匹配；失败 → 丢弃 + `CITATION_INVALID`。
- 形状：

```text
{kind:'material', chunk_id, heading, quote,
 material_id, material_title, collection_id, collection_title,
 chapter_id, chapter, section_id, section, heading_path, page,
 document_version_id, char_start, char_end}
```

- 点击引用打开侧边栏对应节；节不可用 → 只读降级提示。
- `speech` 不含引用/URL/chunk ID。

## 10. 会话与追问

- 追问继承上一轮 Q/A + chunks；
- "为什么？"不按字面检索；
- 主题切换不继承；
- quiz/check 用节点 `title + summary` 生成 query；评分所需 source chunks 必须来自命中；
- 知识库全局共享（KB-008），但计划/记录随当前对话。

## 11. 性能与预算

| 步骤 | 目标 p50 | 本机实测 |
|---|---|---|
| query embedding | ≤100ms | bge-m3 短 query 87ms |
| dense cosine | ≤20ms | 1-2k chunks，精确 cosine |
| FTS5 | ≤10ms | 词法 bigram |
| RRF/聚合 | ≤5ms | 内存 |
| 总计 | ≤150ms | 无 rerank |

- 工具总预算 500ms；嵌入不可用时词法兜底。
- Ollama 默认 `keep_alive=5m`；空闲后首查重新加载（冷启动 ≈2.9s），运行时设 `OLLAMA_KEEP_ALIVE=30m` 或启动 warmup。
- 1-2k chunks 精确 cosine 可行；>5k 或 p50 >50ms 再评估 sqlite-vec。

## 12. 降级

| 场景 | 行为 |
|---|---|
| embedding 不可用 | 词法兜底 + `RETRIEVAL_DEGRADED`；都不可用 → 诚实报错 |
| 未校准 | 返回结果 + `RETRIEVAL_UNCALIBRATED` |
| 索引为空 | "还没有可检索的材料" |
| node 无映射 | 全库 + `MAPPING_ABSENT` |
| 引用校验失败 | 丢弃引用 + `CITATION_INVALID` |
| 版本切换中 | 只读 current + ready；旧版本不参与 |

## 13. 评测与验收

### 13.1 数据集

- `eval/retrieval-labels.json`：5 材料内 + 5 材料外 + 5 部分覆盖 + hard negatives。
- 当前只有测试 md：先用它 + 合成问题搭 harness；真实 40 章标注后替换。
- 每条标注：query、node_id、期望 section/chunk、覆盖判定。

### 13.2 指标

| 指标 | 目标 |
|---|---|
| Recall@k（材料内） | ≥0.9 |
| 引用准确率 | ≥95% |
| 假引用率 | 0 |
| 覆盖率诚实（金标） | 100% |
| 检索 p50 | ≤150ms |
| 工具 p95 | ≤500ms |

**v1 实测（2026-12-09，`rag-sample`）**

- `npm run eval:retrieval`：Recall@6 **1.0**；材料外 zero **5/5**；hard negative 不判 full **5/5**；引用准确率 **1.0**；检索 p50 **91ms**。
- coverage 标签是合成、未校准：`in-3` partial、部分 partial 用例被判 full/zero，已记录为 `coverage_mismatches`，不作为 calibrated 结论。
- 真实验收仍需 40 章材料 + 5/5/5 标注后重新跑；在此之前保持 `RETRIEVAL_UNCALIBRATED`。

**v1.1 真实语料（2026-12-10，5 章 / 13 文档）**

- `tFull=0.60 / tPartial=0.45` 保守阈值：Recall@6 1.0；hard negative 不判 full 1.0；引用准确率 1.0；检索 p50 约 61ms。
- 材料内 full 2/5、partial 3/5；材料外 zero 3/5、partial 2/5。
- 结论：**不会把材料外问题判成 full**，但覆盖率区分仍不足；下一步需要 reranker 或真实 5/5/5 校准，不能声称“成熟检索”。

### 13.3 验收（v1）

| ID | 验收 | 通过标准 |
|---|---|---|
| RE-AC-1 | 不再查 fixtures | `search_materials` 只读 SQLite 当前版本 |
| RE-AC-2 | 材料内问题 | top-k 命中期望 chunk；引用正确 |
| RE-AC-3 | 材料外问题 | zero coverage；明确"没讲"；不编造 |
| RE-AC-4 | 部分覆盖 | partial；请用户缩小问题 |
| RE-AC-5 | 引用 | 100% 来自命中；quote 是原文子串；无假引用 |
| RE-AC-6 | 节点 fallback | 无映射 → 全库 + `MAPPING_ABSENT` |
| RE-AC-7 | 无 web | explain/check 不调用 `search_web` |
| RE-AC-8 | 性能 | 检索 p50 ≤150ms；工具 p95 ≤500ms |
| RE-AC-9 | 校准状态 | 未校准明确 warning；不宣称 calibrated |

> 代码与单测已完成；RE-AC-9 的“真实校准”仍是后续任务，v1 只保证 warning 与安全分支。

## 14. 后续（不在 v1）

1. rerank（cross-encoder / LLM）与消融。
2. section-first / chapter-first 检索（三级向量已存）。
3. 节点映射生成 + 复核队列。
4. 5/5/5 真实校准、阈值版本化。
5. 热点/外部信息检索与时间/信任权重。
6. 联网搜索（v4）。
7. PDF/txt/html 入库后的检索适配。

## 15. 调研参考

- Anthropic, *Contextual Retrieval*：上下文增强 + Contextual BM25 + rerank 的失败率数据。
- *Beyond Chunk-Then-Embed*（SIGIR 2026, arXiv:2602.16974）：结构切分 vs 语义/LLM 切分、晚切块的混合结论。
- DocInsights 2026：RRF/rerank 的跨数据集实证；rerank 是最稳定的增益，但本机 CPU 延迟未验证，故 v1 不做。
- DocuSearch（arXiv:2609.01617）：parent-child + dense/BM25 + RRF + rerank 生产案例。
- 华为云：父子块 + 混合检索 + RRF(k=60) 的中文实践。
- 本机实测（2026-12-09）：bge-m3 短 query p50 87ms；486 字 chunk ≈1.4s；4/8 条 batch ≈1s/chunk。
