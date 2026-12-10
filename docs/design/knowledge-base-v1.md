# 知识库设计总览（索引）

Date: 2026-12-09
Status: **DRAFT — v1 已收敛**
说明: 知识库设计按「摄入（写路径）」和「检索（读路径）」拆成两份文档；本文件只做索引与共享约定。

## 当前状态（2026-12-09）

| 能力 | 状态 |
|---|---|
| 章 = collection，可含多个文档 | 已实现（一个文件夹 = 一章） |
| md / html / txt / pptx → L0-L5 → 真实 BGE-M3 → ready | 已实现 |
| md 结构/切块/span/chunk ID/三级视图 | 已实现 |
| 检索（`search_materials` 切 SQLite） | **已实现**：dense+FTS+RRF、child-first + section 展开、coverage、citations；真实 5/5/5 校准待做 |
| PDF ingest | 上传接收，解析/入库待接 |
| 热点/外部信息 | 未接；schema 预留 |
| 5/5/5 检索校准 | 未做；v1 先带 `RETRIEVAL_UNCALIBRATED` |

## 两份文档

| 文档 | 负责 | 不负责 |
|---|---|---|
| [`knowledge-ingestion-v1.md`](./knowledge-ingestion-v1.md) | 基础学习材料、实时知识热点、外部信息 → 解析、结构、切块、embedding、入库、存储 schema、版本/生命周期、节点映射、编排 | 查询、排序、覆盖率、回答 |
| [`knowledge-retrieval-v1.md`](./knowledge-retrieval-v1.md) | 查询理解、候选生成、稠密+词法融合、section 展开、覆盖率门、引用、上下文 | 内容如何解析/切块/入库；rerank/多模式（后续） |

**为什么拆**：摄入是写路径，检索是读路径；两者只共享 `IndexUnit` 契约。这样摄入可以用假 embedding/内存索引测试，检索可以用固定 fixture 测试，后期开发不会互相绑死。

## 共享词汇

| 名词 | 定义 |
|---|---|
| 基础材料（base） | 用户上传的 document（教材文件）；T0 信任；长期；引用到章/节/页 |
| collection | 用户可见的“章 / 文件夹”；一个 collection 可含多个 document/material |
| 热点（hotspot） | 外部定时采集的时效内容；T1-T3 信任；90 天 TTL；引用到 URL + 时间 |
| section | 引用与上下文的最小结构单元；chunk 的父块 |
| chunk | 检索的最小文本单元；一节可切多个 |
| 三级索引 | chapter=章父（概览/召回），section=节父（引用/上下文），chunk=child（稠密/词法检索）；v1 默认 child-first + section 展开，chapter/section-first 后续 |
| ChildUnit（IndexUnit） | 检索主索引：chunk 的正文、向量、词法、parent_id、来源、时间、信任、状态 |
| ParentUnit（section） | 节父索引：整节文本、child_ids、parent_vector、版本 |
| ChapterUnit | 章父索引：整章文本、section_ids、chapter_vector、版本 |
| trust tier | T0 教材 > T1 官方 > T2 论文 > T3 媒体 > T4 不入库 |
| coverage gate | full / partial / zero 三档；由检索校准阈值决定 |
| 知识缺口 | 检索 zero/partial 时记录的主题信号，供摄入侧优先采集热点 |

## 存储分层（L0-L5）

| 层 | 存什么 | 表 | 可变性 |
|---|---|---|---|
| L0 原始快照 | 原始上传字节 / HTTP 响应体 | `artifacts`、`snapshots` | 不可变，追加 |
| L1 规范化文档 | 正文 + 结构树 + span | `collections`、`materials`、`document_versions`、`chapters`、`sections` | 按版本不可变 |
| L2 Chunk 图 | Chapter / Section / Child + span + 关系 | `chapters`、`sections`、`chunks`、`chunk_edges` | 派生，可重建 |
| L3 向量 | Child/Section/Chapter embedding + 模型/版本 | `chunk_embeddings`、`section_embeddings`、`chapter_embeddings` | 派生，可重建 |
| L4 溯源与策略 | Provenance / trust / freshness / review | `materials`、`sources`、`review_events`、`node_mappings`、`calibrations`、`knowledge_gaps` | 随状态变化/追加 |
| L5 运行记录 | Ingestion Run / index state | `ingest_runs`、`ingest_events`、`index_state` | 追加 |

## 与 v3 的契约差异（落地需 addendum / OpenSpec change）

| # | v3 原文 | 本设计 | 处理 |
|---|---|---|---|
| 1 | §3.1 只允许 `.md/.html` ≤5MB，全文无 PDF | 支持 pdf/md/txt/html；PDF ≤30MB，文本 ≤5MB | v3 addendum 或 OpenSpec change |
| 2 | §3.1 去重返回 `409 MATERIAL_DUPLICATE` | 单文件保持 409；批量逐文件 `duplicate:true`，不整批失败 | addendum 明确批量语义 |
| 3 | §3.2 映射需用户确认后写 `node_state` | 高置信度自动接受 + 审计；未校准前仍人工确认 | addendum（KB-010 覆盖 v3） |
| 4 | §9 精确 cosine 假设 20-50 chunks | 实际 1-2k chunks；benchmark gate 后再上 sqlite-vec | addendum 更新规模假设 |
| 5 | v2.6 §2 的 `materials`/`chunks` schema | 重建 `materials`（`kind/source_id/canonical_url`，`stored_path` → `artifacts/snapshots`）；扩展 format；新增 chapters/sections/ingest_runs/node_mappings 等 | 迁移 + addendum |
| 6 | §9 联网搜索 v3 MUST NOT 调用 | 摄入只做注册表内的后台热点采集，查询时不现搜；回答侧仍不做 web | 遵循 v3；热点与 web search 分开 |
| 7 | `citations_json` 形状 `{chunk_id,heading,quote}` | 保留三字段，追加 display/来源/时间字段 | 兼容超集 |

**落地方式**：md 摄取/存储已以 `9f8c93d` 落地；`openspec/changes/add-knowledge-retrieval/` 已 apply，检索切到 SQLite。v3 差异的 addendum/OpenSpec change 仍待补；真实 5/5/5 校准完成后再 archive 检索 change。`current-v3.md` 正文不改。

## 阅读顺序

1. `knowledge-ingestion-v1.md` §0-§2：先看两条摄入线和外部信息边界。
2. §5-§7：解析、结构、切块（核心，含完整例子）。
3. §8：存储与索引设计（SQLite schema、父子索引落表、向量/词法/文件、查询模式、迁移）；§9-§10：入库/生命周期、编排。
4. `knowledge-retrieval-v1.md` §0-§3：检索总管线。
5. §4-§9：查询、候选、排序、覆盖率、引用。
6. 两份文档的“开放问题”和“调研参考”。

## 调研依据（2026-12）

- Anthropic *Contextual Retrieval*：https://www.anthropic.com/news/contextual-retrieval
- *Beyond Chunk-Then-Embed*（SIGIR 2026, arXiv:2602.16974）：https://arxiv.org/abs/2602.16974
- Docling 文档解析：https://github.com/docling-project/docling
- BGE-M3：https://arxiv.org/abs/2402.03216
- DocInsights 2026（RRF/rerank）：https://aclanthology.org/2026.docinsights-1.pdf
- DocuSearch（混合检索生产案例）：https://export.arxiv.org/abs/2609.01617
- DynaTree（时效性检索）：https://arxiv.org/abs/2605.31377
- 华为云父子块/混合检索实践：https://bbs.huaweicloud.com/blogs/516945
