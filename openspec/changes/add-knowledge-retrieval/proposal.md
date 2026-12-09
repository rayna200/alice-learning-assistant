# Proposal

## Why

md 知识摄取已经能写入 SQLite 的 L0-L5 和三级视图（`9f8c93d`），但 `search_materials` 仍查 `server/fixtures.mjs`，上传的真实材料不参与问答。现在需要把检索切到 SQLite，让 explain/check 能基于真实 chunk 回答、带真实引用，并在材料没讲时诚实说“没讲”。

本 change 只做 v1 最小诚实闭环，不把未验证的 rerank、多召回模式、节点映射和联网一起塞进来。

## What Changes

- **检索数据源**：`search_materials` 从 fixtures 切到 SQLite；只读当前 `document_version`、`materials.status='ready'`、`sections.status='active'`、active `embedding_version`。
- **候选生成**：bge-m3 query embedding + dense cosine top 50；FTS5 词法 top 50；RRF(k=60) 融合。
- **召回模式**：v1 只做 child-first；命中 chunk 后按 section 聚合、展开 section 上下文；引用定位到节。
- **覆盖率门**：full / partial / zero 三档；没有 5/5/5 校准时返回 `RETRIEVAL_UNCALIBRATED` warning，不宣称 calibrated。
- **引用**：只来自本轮命中；`quote` 必须是 chunk 原文子串；`speech` 不含引用/chunk ID。
- **节点 fallback**：`node_mappings` 没有有效映射时走全库，带 `MAPPING_ABSENT` warning。
- **Agent 行为**：explain/check 移除 `search_web` fixtures 兜底；zero coverage 走“这份资料没讲 + 通用知识（标注）/换材料”。
- **评测**：用现有测试 md + 合成问题搭 5/5/5 harness；真实 40 章标注后替换。
- **BREAKING（内部）**：`search_materials` 的内部返回从数组改为 `{hits, coverage, warnings}`；agent 适配为 `observations.materials = hits`，mock/MiMo 的现有 display 字段保持不变。

明确不做（v1）：cross-encoder/LLM rerank、section-first/chapter-first、节点映射生成/复核、热点/外部信息检索、联网搜索、PDF/txt/html 检索适配。

## Capabilities

### New Capabilities

- `knowledge-retrieval`: SQLite 当前版本上的知识检索：dense+FTS+RRF 候选、child-first、section 展开、覆盖率门、真实引用、节点 fallback。

### Modified Capabilities

- 无。

## Impact

- 代码：新增 `server/kb/retrieval.mjs`；修改 `server/tools.mjs`、`server/agent.mjs`；可能新增只读检索 preview 接口。
- 数据：不改 schema；只读现有 `materials` / `document_versions` / `sections` / `chunks` / `chunk_embeddings` / `index_state` / 视图。
- 测试/评测：新增检索单测；`eval/retrieval-labels.json` 最小 harness（当前测试 md + 合成问题）。
- 文档：`knowledge-retrieval-v1.md` 为 v1 依据；`knowledge-base-v1.md` 更新状态。
- 不影响语音、TTS、quiz、计划、记忆。
