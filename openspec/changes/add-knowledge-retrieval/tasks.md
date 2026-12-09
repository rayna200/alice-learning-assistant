# Tasks

## 1. 检索基础与只读契约

- [ ] 1.1 新增 `server/kb/retrieval.mjs` 骨架，读取 `index_state.active_embedding_version` 与检索配置；用单测断言返回 `{version,model,dim}`，缺记录时返回 `RETRIEVAL_UNCALIBRATED` 的依赖 warning。
- [ ] 1.2 实现当前版本过滤 SQL（`document_versions.is_current=1`、`materials.kind='base'`/`status='ready'`、`sections.status='active'`、`chunk_embeddings.status='active'`）；用内存库种子数据断言旧版本/fixtures 不返回。

## 2. 候选生成与融合

- [ ] 2.1 复用 `server/kb/embed.mjs` 生成 query embedding，读取 active `embedding_version` 的 chunk 向量并做精确 cosine top 50；验证维度 1024、tie-break `chunk_id` 升序。
- [ ] 2.2 复用 `buildTerms` 生成中文 bigram/英文词法查询，执行 FTS5 `MATCH ... OR ...` top 50；验证中文术语能召回、空 query 不崩溃。
- [ ] 2.3 实现 RRF(k=60) 融合两路候选并取 top 50；验证两路都命中时分数高于单路，单路可用时仍返回结果。

## 3. Section 聚合、覆盖率与引用

- [ ] 3.1 实现 child → section 聚合与展开：每节最多 2 个 chunk、top 3-4 节、section display context；验证返回的 `section_id`/`heading` 与 `parent_unit` 一致。
- [ ] 3.2 实现 coverage full/partial/zero：优先读 `calibrations`，无记录用临时阈值并带 `RETRIEVAL_UNCALIBRATED`；验证三种分支和未校准 warning。
- [ ] 3.3 实现 citation 构造与校验：只取本轮命中、`quote` 必须是 chunk 原文子串、`speech` 不含引用；验证假 chunk/错误 quote 被丢弃并记 `CITATION_INVALID`。
- [ ] 3.4 实现 `node_id` 无有效映射的全库 fallback + `MAPPING_ABSENT`；验证有/无 `node_mappings` 两种路径。

## 4. Agent 与 API 集成

- [ ] 4.1 把 `server/tools.mjs#searchMaterials` 改为接收 `db` 的 SQLite 实现并返回 `{hits, coverage, warnings}`；验证不再 import `MATERIAL_CHUNKS`，mock/MiMo 仍拿到 display 字段。
- [ ] 4.2 更新 `server/agent.mjs` explain/check：使用 `result.hits`，移除 `search_web` fixtures 兜底，zero 分支保留“没讲 + 通用知识/换材料”；验证 explain/check 不再调用 `search_web`。
- [ ] 4.3 增加只读 `POST /api/retrieval/preview`（query/node_id/top_k）用于调试与评测；验证不写 turn/不触发 ingest。
- [ ] 4.4 更新 health/debug 输出（active embedding version、coverage 配置），验证服务启动和 `GET /api/health` 可读。

## 5. 评测、测试与文档

- [ ] 5.1 建立 `eval/retrieval-labels.json` 最小 5 材料内 + 5 材料外 + 5 部分 + hard negatives（当前测试 md + 合成问题）；验证 harness 能读取并输出 Recall@k/引用准确率/coverage。
- [ ] 5.2 增加检索单测（dense/FTS/RRF、section 聚合、coverage、citations、node fallback）；运行 `npm test` 全绿。
- [ ] 5.3 用当前测试 md + 真实 bge-m3 跑一次检索 smoke，记录 p50、命中 section、引用；验证 p50 ≤150ms（query embedding 已测 87ms）。
- [ ] 5.4 更新 `docs/design/knowledge-retrieval-v1.md` 与 `docs/design/knowledge-base-v1.md` 的状态/实测；验证文档描述与实现一致（fixtures 已移除、v1 边界一致）。

## Workflow follow-up

- 评审通过后按 OpenSpec apply 流程实现本 change。
- 归档前补齐真实 40 章材料的 5/5/5 标注与阈值校准；未完成时保持 `RETRIEVAL_UNCALIBRATED`。
