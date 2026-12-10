# Spec Delta

## Purpose

在已入库的 SQLite 知识库上提供可引用的检索：把 `search_materials` 从 fixtures 切到当前文档版本，返回真实 chunk、覆盖率判定与引用，供 agent 诚实回答。

## ADDED Requirements

### Requirement: 检索只读当前 SQLite 版本

系统 SHALL 只从 `document_versions.is_current=1`、`materials.status='ready'`、`sections.status='active'`、active `embedding_version` 的 chunk 检索；MUST NOT 返回 fixtures 或旧版本内容。

#### Scenario: 当前版本命中
- **WHEN** 用户查询一条已入库 md 的问题
- **THEN** 结果 chunk 属于 current `document_version`，且 `chunk_id` 可在 `chunks` 表中找到

#### Scenario: 不返回旧版本或 fixtures
- **WHEN** 数据库存在 superseded 版本或 fixtures 数据
- **THEN** 检索结果 MUST NOT 包含它们的 chunk

### Requirement: dense + FTS + RRF

系统 SHALL 用 bge-m3 query embedding 做 dense cosine，并用 FTS5 做词法召回；两路 MUST 通过 RRF(k=60) 融合，默认返回 top 6。

#### Scenario: 混合召回
- **WHEN** 查询包含材料中的中文术语
- **THEN** 结果包含 dense 或 FTS 候选，且按 RRF 分数排序

#### Scenario: 词法不可用
- **WHEN** FTS5 查询失败
- **THEN** 系统只用 dense 排名继续返回结果，并记录 warning

### Requirement: child-first + section expansion

系统 SHALL 以 chunk 为检索单位；命中后 MUST 按 section 聚合、展开 section 上下文；引用 MUST 定位到 section。

#### Scenario: 命中 chunk 展开 section
- **WHEN** 检索命中一个 chunk
- **THEN** 返回结果包含其 section 的 heading 与 display context，引用 `section_id` 正确

### Requirement: coverage gate

系统 SHALL 返回 full / partial / zero 三档覆盖率；未完成 5/5/5 校准时 MUST 带 `RETRIEVAL_UNCALIBRATED` warning，MUST NOT 声称 calibrated。

#### Scenario: 材料内 full
- **WHEN** top 分数达到 full 阈值且至少有 2 个相关命中
- **THEN** `coverage=full`

#### Scenario: 部分覆盖
- **WHEN** top 分数位于 partial 与 full 阈值之间
- **THEN** `coverage=partial`，并建议用户缩小问题

#### Scenario: 材料外 zero
- **WHEN** top 分数低于 partial 阈值
- **THEN** `coverage=zero`，明确返回“这份资料没讲”

### Requirement: citations

系统 SHALL 只从本轮命中生成引用；`quote` MUST 是 chunk 原文子串；`speech` MUST NOT 包含引用或 chunk ID。

#### Scenario: 引用校验
- **WHEN** 生成引用
- **THEN** `chunk_id` 在本轮 retrieved set 中且 `quote` 匹配原文；否则丢弃并记录 `CITATION_INVALID`

### Requirement: node fallback

系统 SHALL 在 `node_id` 没有有效映射时走全库 fallback，并带 `MAPPING_ABSENT` warning。

#### Scenario: 无映射
- **WHEN** `search_materials` 带 `node_id` 但 `node_mappings` 为空
- **THEN** 返回全库结果并带 `MAPPING_ABSENT` warning

### Requirement: no web fallback

系统 SHALL NOT 在 explain/check 调用 `search_web`；zero coverage 只允许“通用知识（标注）”或换材料/节点。

#### Scenario: 材料没讲
- **WHEN** `coverage=zero`
- **THEN** agent 不调用 `search_web`，返回“没讲”分支

### Requirement: performance budget

系统 SHALL 在检索阶段达到 p50 ≤150ms、`search_materials` p95 ≤500ms；embedding 不可用时 MUST 词法降级并带 `RETRIEVAL_DEGRADED`。

#### Scenario: 正常检索延迟
- **WHEN** 查询短中文问题
- **THEN** 检索阶段 p50 ≤150ms

#### Scenario: embedding 不可用
- **WHEN** Ollama embedding 超时或不可用
- **THEN** 用 FTS 兜底返回结果，并带 `RETRIEVAL_DEGRADED` warning

### Requirement: eval harness

系统 SHALL 提供 5 材料内 + 5 材料外 + 5 部分覆盖 + hard negatives 的检索标注 harness；真实标注未完成时 MUST 标记 uncalibrated。

#### Scenario: 评测运行
- **WHEN** 运行检索评测
- **THEN** 输出 Recall@k、引用准确率、覆盖率判定；缺真实标注时带 `RETRIEVAL_UNCALIBRATED`
