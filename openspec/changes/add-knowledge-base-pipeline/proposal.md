# Proposal

## Why

上传入口已经有了，但上传的文件只是被存下来：PDF 解析、章节切分、chunk、embedding、检索、节点映射都还没做，Agent 的 `search_materials` 仍在读 fixtures。用户的实际语料是多份材料、约 40 章、PDF / md / txt / HTML，且需要引用到"节"；没有真正的知识库，爱丽丝就无法基于这些材料稳定回答、给出出处、判断"材料里没讲"。

## What Changes

- **导入与解析**：支持文本型 PDF、md、txt、HTML；一个文件 = 一章；批量导入、逐文件状态/失败重试；PDF 去页眉页脚/页码/断行；不做 OCR。
- **结构**：新增 `materials → chapters → sections → chunks`；节是引用粒度；章标题来自 PDF 大纲/首标题/文件名，可手动改。
- **分块**：按节边界切 chunk，500-800 token，15% overlap；稳定内容哈希 + chunker/normalization 版本。
- **Embedding / 索引**：bge-m3 1024 维；先精确 cosine + 中文 bigram 关键词；40 章 benchmark 后决定是否加 sqlite-vec / LanceDB。
- **检索与引用**：`search_materials` 改为读 SQLite；节点优先 → 全材料回退 → 覆盖判断；top-k=6；返回节级引用；材料外明确说"没讲"。
- **节点映射**：10 个概念节点；高置信度自动接受 + 审计；低置信度/stale 人工复核；重导入标 stale，不静默改指向。
- **知识库 UI**：侧边栏"材料 → 章 → 节"树、导入状态、chunk 数、映射状态；点击引用打开对应节。
- **Agent 集成**：`server/tools.mjs` 的 `search_materials` 从 fixtures 切到知识库；Agent 运行时不改骨架。
- **评测**：检索 5/5/5 + hard negatives、节级引用正确率、导入成功率、重导入稳定性、映射准确率。

不是本次范围：OCR/扫描 PDF、图片/公式结构化、网页抓取、旧版本全文保留、跨用户知识库。

## Capabilities

### New Capabilities

- `knowledge-base`: 材料导入与解析、章/节结构、chunk、embedding、检索、节级引用、节点映射和知识库 UI 状态。

### Modified Capabilities

- 无（项目当前没有已归档的 specs）。

## Impact

- **服务端**：新增 ingest / parse / chunk / embed / retrieve / mapping 模块；扩展 `server/db.mjs` schema；`server/tools.mjs` 的 `search_materials` 改读 SQLite；`server/index.mjs` 上传路由扩展状态/重试。
- **数据**：新增 `chapters`、`sections`、`chunks`、`chunk_embeddings`、`node_mappings`、`ingest_runs`、`artifacts`；现有 `materials` 表扩展。
- **依赖**：文本 PDF 解析器、bge-m3 via Ollama（当前机器未安装）、可选 vector index。
- **UI**：侧边栏知识库从扁平文件列表升级为树 + 状态 + 映射复核；拖拽上传已有，不改交互骨架。
- **Agent**：`search_materials` 的输出变为真实 chunk + 节级引用；Agent 骨架、四层存储、MiMo adapter 不变。
- **测试/文档**：新增 ingestion/retrieval/mapping 测试与评测集；更新知识库交接文档与设计文档。
