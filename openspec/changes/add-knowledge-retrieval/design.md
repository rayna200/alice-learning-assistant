# Design

## Context

- md 摄取已经实现：`server/kb/schema.mjs` 建 L0-L5；`server/kb/ingest.mjs` 把 md 写成 `document_versions` / `chapters` / `sections` / `chunks` / embeddings；`child_unit` / `parent_unit` / `chapter_unit` 三个视图可用。
- 本机 BGE-M3 已实测：1024d，短 query p50 87ms；476 字 chunk ≈1.4s；Ollama 0.40.21。
- 当前 `server/tools.mjs#searchMaterials` 仍查 `MATERIAL_CHUNKS` fixtures；`agent.mjs` 在空结果时会调 `search_web` fixtures。
- `node_mappings` / `node_state` 目前为空；没有热点数据；没有 5/5/5 标注集。
- 约束：v3 要求材料优先、材料外不冒充、引用来自实际命中、不做 web；检索 p50 ≤150ms、工具 p95 ≤500ms。

## Goals / Non-Goals

**Goals:**

- `search_materials` 只读 SQLite 当前版本，返回真实 chunk + section 上下文 + citations。
- dense + FTS5 + RRF；v1 默认 child-first。
- coverage full/partial/zero；未校准时明确 warning。
- 节点无映射时全库 fallback；explain/check 不再走 web fixtures。
- 提供可重复的 5/5/5 harness 和单测。

**Non-Goals:**

- cross-encoder/LLM rerank；
- section-first/chapter-first；
- 节点映射生成/复核；
- 热点/外部信息检索；
- 联网搜索；
- PDF/txt/html 检索适配；
- 真实 5/5/5 校准结论（只留 harness 和 warning）。

## Decisions

### D1: v1 只做 child-first

- 选择：chunk 为检索单位；命中后按 section 聚合、展开 section；chapter 只作引用/展示。
- 理由：当前只有 md 小语料，child-first + section 展开已能覆盖“具体问题 + 引用到节”；三种召回模式需要真实 query 分布才能调，先不做。
- 备选：section-first/chapter-first 一次做全 → 查询意图规则和验收面膨胀，暂不做。

### D2: dense + FTS5 + RRF

- 选择：bge-m3 query embedding top 50 + FTS5 bigram top 50，RRF(k=60)，取 top 6。
- 理由：FTS 在入库时已写入 `chunks.terms` 和 `chunk_fts`；中文术语/缩写靠词法补召回，RRF 不需要分数归一化。
- 备选：只 dense → 专有名词漏召回；只 FTS → 语义泛化差；加权分数融合 → 需要调参，v1 不做。

### D3: v1 不做 rerank

- 选择：不引入 cross-encoder/LLM rerank；用 RRF + 简单权重。
- 理由：本机 CPU 未测 rerank 延迟；150ms 预算下先保稳。DocInsights 2026 显示 rerank 是稳定增益，但需要单独模型/延迟验证，放到下一刀。
- 备选：bge-reranker → 需下载模型并测 CPU；LLM rerank → 成本/延迟高。

### D4: coverage 用临时阈值 + uncalibrated warning

- 选择：从 `calibrations` 读阈值；没有记录时用配置里的临时 `t_full/t_partial`，结果带 `RETRIEVAL_UNCALIBRATED`。
- 理由：5/5/5 标注集尚未建立，不能违反 INV-9 宣称 calibrated；但完全禁用 grounded 会阻塞开发。
- 备选：严格禁用 → 不能验证链路；不做门 → 不诚实。二者都不选。

### D5: node_id 无映射走全库

- 选择：有 `auto/confirmed` 映射才做节点范围；否则全库 + `MAPPING_ABSENT`。
- 理由：`node_mappings` 为空，映射生成是独立能力；不能因为缺映射就让检索不可用。
- 备选：失败 → 不可用；本刀生成映射 → 范围膨胀。

### D6: 移除 web fixtures 兜底

- 选择：explain/check 在 `coverage=zero` 时不再调用 `search_web`；返回“没讲”分支。
- 理由：v3 明确 v3 不做 web；fixtures web 会让“材料诚实”验收失真。
- 备选：保留 fixtures → 与 v3 冲突。

### D7: 内部返回 `{hits, coverage, warnings}`

- 选择：`searchMaterials` 返回结构对象；agent 设置 `observations.materials = hits`，`observations.retrieval = {coverage,warnings}`；mock/MiMo 仍拿到原有 display 字段。
- 理由：coverage 是工具结果的一部分，不应塞进数组；同时保持现有 compose 兼容。
- 备选：返回数组 + 挂属性 → 隐式契约，不选。

### D8: 只读 active embedding version

- 选择：从 `index_state.active_embedding_version` 读 `{version,model,dim}`；query embedding 与入库必须同版本。
- 理由：避免模型升级期间新旧向量混用；`chunk_embeddings` 已有版本化主键。
- 备选：读所有版本 → 维度/语义不一致。

### D9: 评测先合成后真实

- 选择：用当前测试 md + 合成问题建 `eval/retrieval-labels.json` 最小 5/5/5；真实 40 章材料后替换。
- 理由：先搭 harness 和断言，真实标注不阻塞实现；未真实标注时保持 uncalibrated。

## Risks / Trade-offs

- [临时阈值误判 full/zero] → 结果带 `RETRIEVAL_UNCALIBRATED`，验收不宣称 calibrated；后续用 5/5/5 替换。
- [FTS bigram 对长 query 召回差] → 用 OR 连接 terms；dense 为主；后续测词法权重。
- [Ollama 空闲卸载导致首查 2.9s] → 设 `OLLAMA_KEEP_ALIVE=30m` 或应用启动 warmup；工具超时要有降级。
- [node 映射为空导致全库噪声] → `MAPPING_ABSENT` warning；评测覆盖无节点场景。
- [移除 web 兜底让 demo 答案变少] → 这是 v3 要求；zero 分支给“通用知识（标注）/换材料”，不编造。
- [chunk 引用与 section 展开不一致] → 引用 quote 从 child 原文取；section 只作上下文；运行时校验 chunk_id + quote。
- [版本切换中读到半成品] → 只读 `is_current=1` + `status='ready'`；写入事务保证。

## Migration Plan

- 无 schema 迁移；只读现有 SQLite。
- 代码切换：新增 `server/kb/retrieval.mjs`；`tools.mjs#searchMaterials` 改为接收 db 的 SQLite 实现；`agent.mjs` 适配返回对象并移除 web 兜底。
- 回滚：revert 本 change 的代码提交即可回到 fixtures；数据库不需要回滚。
- 文档：`knowledge-retrieval-v1.md` 是 v1 依据；`knowledge-base-v1.md` 状态同步。

## Open Questions

- 临时 `t_full/t_partial` 的具体数值：实现时用当前测试 md 的分数分布定一个保守值，并在 eval 中记录；不影响 spec 契约。
- 真实 40 章材料何时可用：不阻塞 v1 harness；校准作为后续任务。
