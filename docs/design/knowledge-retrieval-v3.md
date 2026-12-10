# 知识检索设计 v3

Date: 2026-12-10
Status: **v3 已实现（个人使用；小样本校准）**
Scope: SQLite 当前版本 → 候选召回 → 融合 → rerank → coverage → 回答依据 → 引用。
Related: `knowledge-ingestion-v3.md`（写路径）、`knowledge-base-v1.md`（索引与共享词汇）。

> 一句话：先用 dense + FTS 找候选，RRF 融合并去重，本地 cross-encoder 重排 top 8，再用校准过的 coverage 判断“材料讲没讲”，最后用抽取式句子回答并给出真实引用。

## 0. 当前能力

| 能力 | 状态 | 说明 |
|---|---|---|
| SQLite 当前版本检索 | ✅ | 只读 current + ready + active section |
| dense 语义召回 | ✅ | BGE-M3 1024d，exact cosine |
| FTS5 关键词召回 | ✅ | 中文 bigram，和 dense 并行 |
| RRF 融合 | ✅ | k=60 |
| 跨文档去重 | ✅ | 完全重复 + 长文本包含关系 |
| 本地 rerank | ✅ | `bge-reranker-v2-m3` int8 ONNX，top 8 |
| coverage | ✅（已校准） | rerank score + dense + term，20 条校准 |
| partial 回答 | ✅ | 回答已覆盖部分 + 明确缺口 + 引用 |
| 真实引用 | ✅ | 只来自本轮命中，quote 是原文子串 |
| 追问继承 | ✅ | 上一轮用户问题 + 当前追问 |
| 检索诊断 | ✅ | 返回条数、候选数、rerank 延迟 |
| 本地 LLM 回答 | ⚠️ 可选 | 本机 3B 模型实测 20–44s，默认关闭 |
| section-first / chapter-first | ❌ 后续 | 三级向量已存，当前 child-first |
| 节点映射 | ❌ 后续 | `node_mappings` 为空；agent 走全库 |

当前库：18 个 collection、188 个 active 文档、186 个可检索文档、3,611 个可检索 chunk。

## 1. 技术栈

| 层 | 工具 / 版本 |
|---|---|
| 运行时 | Node.js 24.21 |
| 检索服务 | Fastify 5、`node:sqlite`、WAL |
| 向量 | Ollama `bge-m3`，1024d |
| 词法 | SQLite FTS5，中文 bigram |
| 融合 | RRF(k=60) |
| Rerank | `@huggingface/transformers` 4.3.2 + `onnxruntime-node` |
| Rerank 模型 | `bge-reranker-v2-m3` int8 ONNX，约 544MB |
| 前端 | React 19 / Vite 8，检索诊断卡 |
| 评测 | `node --test` + `scripts/retrieval-eval.mjs` |

Reranker 模型缓存在 `data/models`（gitignore）；直连 HuggingFace 不通时用：

```bash
HF_ENDPOINT=https://hf-mirror.com/
```

## 2. 检索管线

```text
用户问题
→ needsKnowledge / phase 判定
→ 追问继承（上一轮用户问题 + 当前追问）
→ query embedding（BGE-M3）
→ dense top 50
→ FTS5 top 50
→ RRF(k=60) 融合
→ 跨文档去重
→ rerank top 8（128 tokens）
→ 按 section 聚合（最多 4 节，每节最多 2 chunk）
→ coverage（校准阈值）
→ 抽取式回答 + 引用
→ UI 检索卡 / 引用卡
```

### 2.1 触发条件

`needsKnowledge` 命中后在 `explain / chat / check` 都可检索；`command / plan / quiz` 不检索。  
`phase` 只决定回答风格，不决定是否查资料。

追问：

```text
“为什么？”“那它呢？”“继续”
→ 上一轮用户问题 + 当前追问
```

不拼助手回答，避免把生成内容当成材料。

### 2.2 候选生成

- 只读 `document_versions.is_current=1`、`materials.status='ready'`、`sections.status='active'`。
- 排除 `materials.deleted_at IS NOT NULL` 和 `role='artifact'`。
- dense：BGE-M3 query embedding，精确 cosine，top 50。
- FTS：中文 bigram + 英文/数字 token，OR 匹配，top 50。
- RRF：两路排名融合，k=60；单路命中仍保留。

### 2.3 去重

跨文档先按规范化文本去重：

- 完全相同的 chunk 文本；
- 长文本包含关系（≥80 字符）。

目的：避免同一份笔记的多个副本占满 section 槽位。

## 3. Rerank

### 3.1 模型与运行参数

| 项 | 值 |
|---|---|
| 模型 | `onnx-community/bge-reranker-v2-m3-ONNX` |
| 精度 | int8 / q8 |
| 输入 | `query + heading_path + chunk.text` |
| 最大长度 | 128 tokens |
| 候选数 | top 8 |
| batch | 4 |
| ONNX 线程 | 8 |
| 缓存 | query + chunk_id，命中后 0ms |
| 失败 | 回退 RRF + `RERANK_DEGRADED` |

### 3.2 为什么是 top 8 / 128

本机实测：

- top 12 × 256 tokens：约 5–6 秒，不可用于对话。
- top 8 × 128 tokens：约 0.9–2.6 秒，作为当前折中。
- 4 条短文本首次预热约 156ms；模型加载约 2.1 秒。

rerank 只改排序；coverage 使用 rerank top score，但 dense/term 仍参与 full 判定。

### 3.3 父子索引在检索里的位置

当前是 **child-first + parent 展开**：

```text
dense/FTS 命中 chunk（child）
→ 按 section_id 聚合
→ 每个 section 取最多 2 个 chunk
→ 取 top 3-4 sections
→ 从 sections 的 char_start/char_end 展开父块
→ 回答和引用锚定到 section
```

- 父块 = `sections`，子块 = `chunks`；`sections.parent_section_id` 支持嵌套节。
- `parent_unit` / `child_unit` / `chapter_unit` 视图已存在。
- `section_embeddings`（mean_child）和 `chapter_embeddings`（mean_section）已生成；当前**不用于排序**，留给 section-first/chapter-first。
- 455 个 section 是纯标题/空节，没有 chunk，因此没有父向量；检索不会选中它们。
- 引用使用 section 作为锚点，quote 仍是 child 原文；父块只负责上下文和可读定位。

## 4. 覆盖率

### 4.1 校准阈值

最新校准写入 `calibrations` 表：

```json
{
  "threshold_full": 0.55,
  "threshold_partial": 0.45,
  "rerank_full": 0.9,
  "rerank_partial": 0.15,
  "min_term_coverage": 0.2
}
```

规则：

- `full`：rerank ≥ 0.9，dense ≥ 0.55，term ≥ 0.2，至少 2 条命中。
- `partial`：rerank ≥ 0.15。
- `zero`：其余。
- rerank 不可用时回退 dense + term；只有还没有 calibration 记录时才带 `RETRIEVAL_UNCALIBRATED`。

### 4.2 三分支行为

| coverage | 行为 |
|---|---|
| full | 回答 + 引用 |
| partial | 回答已覆盖部分 + “其余部分材料里没有展开” + 引用 |
| zero | “这份资料没讲” + 建议换材料/节点；不编造 |

## 5. 回答层

### 5.1 默认：抽取式句子

不调用 LLM，流程：

1. 取 rerank/dense 最高的 2 个不同 section；
2. 把 chunk 文本按句号/问号/分号切句；
3. 过滤流程图、`S1[...]`、长串分隔线等噪声；
4. 选与问题词重合度更高、长度合适的句子；
5. 拼成 1–2 句回答，引用仍由 `retrieval.citations` 生成。

优点：快、无 API token、引用可控。  
缺点：不是自然语言生成；遇到 PPT/速记仍可能偏生硬。

### 5.2 可选：本地 LLM

`server/providers/ollama-chat.mjs` 支持 `OLLAMA_CHAT_MODEL`。  
本机实测 `qwen2.5:3b` 生成 2–3 句需要 **20–44 秒**，因此 `.env` 默认留空，不进入主链路。  
如果以后有 GPU 或更小模型，可开启；失败会回退抽取式并带 `OLLAMA_FALLBACK`。

## 6. 引用

- 只来自本轮实际命中；模型不能生成 `chunk_id` 或 quote。
- `quote` 是 chunk 原文子串，超长截到 120 字符，优先句末。
- 引用与回答同源：回答用了哪些 hit，引用就从哪些 hit 生成。
- 引用形状包含章、文档、节、page、char span。
- 校验失败丢弃并带 `CITATION_INVALID`。

## 7. API 与 UI

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/retrieval/preview` | 直接查看检索结果、coverage、rerank、命中条数 |
| POST | `/api/units/:id/turns` | 完整回合：路由、检索、回答、引用 |
| GET | `/api/health` | embedding、calibration、rerank 状态 |

前端检索卡显示：

- coverage：完整 / 部分 / 未覆盖
- 返回条数 / 请求条数
- 候选：dense / 关键词 / 融合 / 去重
- top dense、term、耗时、是否校准
- rerank：开启/关闭、模型、`8→8`、延迟
- warnings

知识库区域：

- 默认只显示“本次使用”的文档；
- “查看全部”展开章目录；
- 章级折叠、筛选、全部展开/收起；
- 管理模式下可重试/删除，删除为软删除。

## 8. 评测

### 8.1 数据集

- `eval/retrieval-labels.json`：20 条校准集，5 material_in、5 material_out、5 partial、5 hard_negative。
- `eval/retrieval-holdout.json`：13 条 holdout（5 full、4 partial、3 out、1 hard），不参与阈值选择。
- 每条记录 query、expected coverage、可选的 expected section 子串。
- 校准：`npm run calibrate:retrieval`；评测：`npm run eval:retrieval -- --labels eval/retrieval-holdout.json`。
- 单元/集成测试：`npm test` 20/20。

### 8.2 结果

校准集（20 条）：

- material_in full：5/5
- material_out zero：5/5
- partial：5/5
- hard negative 不判 full：5/5
- Recall@6：1.0
- 引用准确率：1.0

holdout（13 条，标签按实际材料覆盖修订）：

- full：5/5
- partial：4/4
- material_out zero：3/3
- hard negative 不判 full：1/1
- Recall@6：1.0
- 引用准确率：1.0

注意：这是 **小样本**，不是统计保证；holdout 标签修订过 5 条（原先把“未覆盖/部分覆盖”写成了 full）。阈值没有根据 holdout 再调。

### 8.3 性能

- rerank：约 0.9–2.6 秒；命中缓存 0ms。
- 总检索：约 1.3–4.7 秒；评测 p50 在 1.5–3.1 秒之间波动，受 CPU 负载/散热影响。
- 目标 p95 ≤3 秒 **没有在所有运行中稳定达到**；当前属于可交互，不是语音级低延迟。

## 9. 降级与边界

| 场景 | 行为 |
|---|---|
| rerank 模型不可用 | 回退 RRF + `RERANK_DEGRADED` |
| 未校准 | 返回结果 + `RETRIEVAL_UNCALIBRATED` |
| node 无映射 | API 走全库 + `MAPPING_ABSENT`；agent 目前不传 node_id |
| 没有 ready 材料 | “还没有可检索的材料” |
| 引用校验失败 | 丢弃 + `CITATION_INVALID` |
| 关键词候选为空 | dense 单独工作 |
| 搜索引擎不可用 | 词法兜底/诚实报错 |

已知限制：

- 没有 section-first / chapter-first 检索；三级向量已存但未用于排序。
- 节点映射为空，不做节点范围检索。
- DOCX、图片、图表、扫描 PDF 未处理。
- 回答默认抽取式；本地 LLM 在这台 CPU 上过慢。
- 3,611 chunk 用精确 cosine；规模再大需要 sqlite-vec/ANN。
- 20 + 13 条评测样本偏小，需继续积累真实问题。

## 10. 版本与回滚

- `RERANK_ENABLED=0`：关闭 rerank，回退 RRF。
- `RETRIEVAL_T_FULL` / `RETRIEVAL_T_PARTIAL`：dense 阈值。
- `RETRIEVAL_RERANK_FULL` / `RETRIEVAL_RERANK_PARTIAL`：rerank 阈值。
- `RERANK_TOP_N` / `RERANK_MAX_TOKENS` / `RERANK_THREADS`：rerank 资源。
- 校准记录在 `calibrations`，最新一条生效；可回退到旧 payload。
- `node_id` 目前 agent 不传；恢复节点检索需先补 `node_mappings`。

## 11. 验收状态

| ID | 验收 | 状态 |
|---|---|---|
| RE-AC-1 | 只读 SQLite 当前版本 | ✅ |
| RE-AC-2 | 材料内 top-k 与引用 | ✅ |
| RE-AC-3 | 材料外明确没讲 | ✅（holdout 3/3） |
| RE-AC-4 | partial 回答 + 缺口 | ✅（holdout 4/4） |
| RE-AC-5 | 引用来自命中、quote 原文 | ✅ |
| RE-AC-6 | node fallback | ✅ API；agent 暂全库 |
| RE-AC-7 | 无 web 兜底 | ✅ |
| RE-AC-8 | 性能 | ⚠️ p95 未稳定 ≤3s |
| RE-AC-9 | 校准状态 | ✅ 已写入 calibration |

> 结论：检索链路已经完整可个人使用；回答自然度和延迟还不是“成熟产品”级别。下一步优先补真实问题集、节点映射和更快的本地生成，而不是继续堆检索模式。
