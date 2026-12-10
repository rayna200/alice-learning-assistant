# 知识摄取入库设计 v3

Date: 2026-12-10
Status: **v3 已实现（个人使用）**
Scope: 原始资料 → L0-L5 存储 → 可检索的 chunk / section / chapter。
Related: `knowledge-retrieval-v3.md`（读路径）、`knowledge-base-v1.md`（索引与共享词汇）。

> 一句话：一个文件夹是一章（collection），一个章可以包含多个文档；文档先保留原始快照，再解析成 Markdown、按结构切块、用真实 BGE-M3 生成向量，最后只把 `ready` 的当前版本暴露给检索。

## 0. 当前能力

| 能力 | 状态 | 说明 |
|---|---|---|
| md / txt | ✅ | UTF-8 直接读取 |
| html / htm | ✅ | `node-html-parser` 清理脚本/导航，转 Markdown |
| pptx | ✅ | `jszip` 读取 slide XML，按页提取 `<a:t>` 文本 |
| pdf | ✅ | `pdfjs-dist` 抽取文本层，按页生成 section |
| docx | ❌ | 当前未接入；资料库里有 1 个 docx 未入库 |
| 图片 / 图表 / 扫描 PDF | ❌ | 不做 OCR；只取文本层 |
| 章 = collection，多文档 | ✅ | 一个文件夹对应一个章 |
| 文档角色 | ✅ | `course` / `reference` / `artifact` |
| 软删除 / 恢复 | ✅ | `materials.deleted_at`，可恢复 |
| 重试 / 重新入库 | ✅ | `reingest` 生成新版本 |
| 真实 BGE-M3 | ✅ | Ollama `bge-m3`，1024 维 |
| FTS5 词法索引 | ✅ | 中文 bigram，触发器维护 |

当前真实库：**18 个 collection、188 个 active 文档、186 个可检索文档、3,611 个可检索 chunk**。
另有 28 个已软删除文档、2 个 `artifact` 工程工件、1 个 PDF 已入库。

## 1. 技术栈

| 层 | 工具 / 版本 |
|---|---|
| 运行时 | Node.js 24.21、ESM |
| Web | Fastify 5.12、`@fastify/multipart` |
| 数据库 | `node:sqlite` `DatabaseSync`、SQLite、WAL |
| 全文检索 | SQLite FTS5，中文 bigram 词法 |
| Embedding | Ollama 0.40 + `bge-m3` 1024d |
| HTML | `node-html-parser` 9 |
| PPTX | `jszip` 3.10 |
| PDF | `pdfjs-dist` 5（legacy build） |
| 前端 | React 19、Vite 8 |
| 测试 | `node --test` |
| 模型缓存 | `data/models`（gitignore） |

## 2. 存储分层

| 层 | 内容 | 主要表 | 可变性 |
|---|---|---|---|
| L0 原始快照 | 上传字节 / 快照 | `artifacts`、`snapshots` | 不可变，追加 |
| L1 规范化文档 | 正文、版本、结构树 | `collections`、`materials`、`document_versions`、`chapters`、`sections` | 按版本不可变 |
| L2 Chunk 图 | chunk、span、父子关系 | `chunks`、`chunk_edges` | 派生，可重建 |
| L3 向量 | chunk / section / chapter embedding | `chunk_embeddings`、`section_embeddings`、`chapter_embeddings` | 派生，可重建 |
| L4 溯源/策略 | 角色、信任、删除、校准、节点 | `materials`、`sources`、`node_mappings`、`calibrations`、`knowledge_gaps` | 状态可变 |
| L5 运行记录 | 入库运行和事件 | `ingest_runs`、`ingest_events`、`index_state` | 追加 |

### 2.1 关键表

```text
collections(id, title, source_folder, kind, created_at, updated_at)
materials(id, kind, collection_id, title, filename, format,
          size_bytes, content_hash, status, role, deleted_at, ...)
artifacts(hash, path, mime, bytes, created_at)
snapshots(id, material_id, artifact_hash, version_no, is_current, ...)
document_versions(id, material_id, snapshot_id, version_no,
                  normalized_text, parser_version, status, is_current)
chapters / sections / chunks
chunk_embeddings(chunk_id, embedding_version, model, dim, vector, status)
chunk_fts(chunk_id, text, terms)
ingest_runs / ingest_events
calibrations / node_mappings / knowledge_gaps
```

### 2.2 文档角色

| role | 含义 | 是否参与检索 |
|---|---|---|
| `course` | 课程正文、笔记、课件 | 是 |
| `reference` | 参考资料、数据集、作业模板 | 是 |
| `artifact` | 生成物、审计草稿、工程工件 | 否 |

检索 SQL 统一排除 `deleted_at IS NOT NULL` 和 `role = 'artifact'`。

### 2.3 父子索引（Parent-Child Index）

**层级**：

```text
chapter（章）
  └── section（节 / 父块）
        └── chunk（子块 / 检索单元）
```

- 父块 = `sections`；`sections.parent_section_id` 支持节内嵌套。
- 子块 = `chunks`；`chunks.section_id` 必填。
- 顶层章 = `chapters`；`chapter_unit` 视图提供章级聚合。
- `child_unit` / `parent_unit` / `chapter_unit` 三个只读视图分别暴露三层契约。

**父向量**：

- `section_embeddings.source='mean_child'`：section 向量 = 该节 child 向量的 L2 归一化均值。
- `chapter_embeddings.source='mean_section'`：章向量 = section 向量的均值。
- 不额外调用 embedding 模型；父向量完全可从子向量重建。

**当前落表情况（2026-12-10）**：

```text
sections            4,051（其中 455 个是纯标题/空节）
chunks              3,668
section_embeddings  3,596 active（mean_child；当前可检索版本 3,539）
chapter_embeddings    214 active（mean_section）
parent_unit         4,051 rows
child_unit          3,668 rows
```

空节没有 child，因此没有 `section_embedding`；它们保留在结构里用于目录/标题，但不会成为检索父块。

**不变量**：

- 每个 chunk 必须属于一个 section；没有孤儿 child。
- section 的 `child_count` 必须等于当前版本下该节的 chunk 数。
- section 的 `display_text` 用 `char_start/char_end` 从规范化正文切片，保证引用可回查。
- child 变化时 section 版本/父向量重算；section 集变化时 chapter 向量重算。
- 删除/重入库只影响当前活跃版本；父块和子块仍由版本号隔离。

**与检索的契约**：检索先召回 child chunk，再展开 parent section 作为上下文和引用锚点。父向量已存，但当前不参与排序；section-first/chapter-first 是后续能力。

## 3. 入库管线

```text
上传 / 文件夹导入
→ SHA-256 去重
→ artifacts + snapshots（L0）
→ extractDocument（md/txt/html/pptx/pdf）
→ normalizeMarkdown
→ parseMarkdownBlocks / buildMarkdownStructure
→ chunkDocument（500-800 target，硬上限 1000，15% overlap）
→ BGE-M3 embedding（1024d，batch 8）
→ 单事务写入版本、章节、section、chunk、embedding
→ document_versions.is_current=1，material=ready
```

### 3.1 上传与去重

- 单文件上限 100MB；multipart 最多 40 个文件。
- 上传先算 `content_hash`；`materials.content_hash` 唯一，重复文件返回 `duplicate:true`。
- 文件夹导入按章分组；一个请求最多 40 个文件，超过自动分批，避免 Fastify `files` 上限。
- `source_folder` 相同的章复用同一个 collection。

### 3.2 各格式解析

| 格式 | 解析器 | 结构策略 | 失败码 |
|---|---|---|---|
| md/txt | 直接 UTF-8 | Markdown 标题 → chapter/section | `EXTRACT_EMPTY` |
| html | `node-html-parser` | 去 script/style/nav/footer；h1-h6/p/li/tr/pre 转 Markdown | `HTML_EMPTY` |
| pptx | `jszip` + slide XML | 一页一个 section，取 `<a:t>` 文本 | `PPTX_NO_SLIDES` / `PPTX_NO_TEXT` |
| pdf | `pdfjs-dist` | 一页一个 section，取文本层；NFKC 归一化并去掉汉字间多余空格 | `PDF_NO_TEXT` |
| docx | 未实现 | 不接收为可入库格式 | `FORMAT_NOT_IMPLEMENTED` |

限制：

- PPTX 的图片、图表、SmartArt 不抽取；只取文本。
- PDF 只处理有文本层的页面；扫描件没有 OCR。
- HTML 如果是纯 JS 渲染，可能抽成空文本，直接失败而不是入空文档。

### 3.3 切块

- 目标 500–800 tokens，硬上限 1000。
- 优先按标题/段落/表格边界切；长节按句末回退。
- 相邻 chunk 15% overlap。
- 每个 chunk 保留 `char_start/char_end`、`heading_path`、`section_id`、`document_version_id`。
- 空文档或零 chunk 直接失败，不写半成品。

### 3.4 Embedding 与一致性

- `bge-m3` 单条短 query 本机 p50 约 87ms；486 字 chunk 约 1.4s。
- 入库按 batch 8 调用 Ollama；单文档失败会记录 `ingest_runs` 和 `ingest_events`。
- 所有 chunk 向量成功后才完成文档版本；中途失败不会把半成品暴露给检索。
- 当前版本通过 `document_versions.is_current=1` 唯一索引约束。

## 4. 生命周期与运维

### 4.1 状态

- `pending`：等待解析/向量化。
- `ready`：当前版本可检索。
- `failed`：解析、入库或 embedding 失败，记录 `error_code`。
- `deleted_at`：软删除；检索和默认列表隐藏，可通过 restore 恢复。
- `role`：`course / reference / artifact`。

### 4.2 重试与重新入库

- `POST /api/materials/:id/reingest` 创建 `reingest` run。
- 失败文档会先回到 `pending`，成功后生成新版本，旧版本自动 supersede。
- 同一材料保留历史版本；当前版本唯一。
- 删除是软删除，底层 artifact、版本和 chunk 保留，便于恢复。

### 4.3 v3 清理结果

本次实际清理：

- 软删除 28 个：2 个空 HTML、1 个废弃页、4 个 `_check` 生成页、1 个重复 index、19 个重复幻灯片、`rag-sample`。
- 归类 2 个 `artifact`：`_FACT_AUDIT`、`_PLAN`；仍保留记录，但不参与检索。
- 保留 canonical 幻灯片副本；删除较晚导入的重复副本。
- 导入 09 章的 PDF：`AI学习助手RAG系统 AI Coding实现`。

## 5. API 与命令

### 5.1 入库 API

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/materials` | 上传文件；可带 `collection` / `source_folder` |
| GET | `/api/materials` | active 文档列表 |
| GET | `/api/library/tree` | collection → documents |
| GET | `/api/materials/:id/tree` | 单文档 chapter/section/chunk 结构 |
| POST | `/api/materials/:id/reingest` | 重试/重新入库 |
| PATCH | `/api/materials/:id` | 设置 `role` |
| DELETE | `/api/materials/:id` | 软删除 |
| POST | `/api/materials/:id/restore` | 恢复 |
| GET | `/api/ingest-runs/:id` | 运行状态和事件 |

### 5.2 命令

```bash
npm run agent
npm run import:library -- --chapter 09 --server http://127.0.0.1:8788
npm run cleanup:library                 # 默认 dry-run；确认后加 -- --apply
npm run calibrate:retrieval
npm run test
npm run build
npm run rerank:bench
```

## 6. 验收与限制

已完成：

- md / txt / html / pptx / pdf 端到端入库。
- collection 多文档、role、软删除、恢复、重入库。
- 真实 BGE-M3 向量；FTS5 词法索引。
- `npm test` 20/20；PDF 真实文件手动验证通过。

未完成 / 已知限制：

- DOCX 不支持；资料库中 1 个 docx 未入库。
- 图片、图表、扫描 PDF 不支持 OCR。
- 2 个空 HTML 已删除，不是解析成功。
- 没有“查看 chunk 编辑器”；目前只提供 tree API。
- 没有自动清理空 collection 的定时任务（cleanup 脚本会做一次）。
- 主题分类只到 `role`，没有更细的课程/资料/草稿分类。

## 7. 设计取舍

- **章节用 collection，而不是给每份资料建 chapter**：符合“一个文件夹一章、一章多个文档”的资料库结构。
- **保留原始 artifact/snapshot**：解析失败、换 parser 或重入库时不需要重新上传。
- **只暴露当前 ready 版本**：避免半成品和旧版本混入检索。
- **artifact 不进检索**：生成页、审计草稿不污染知识问答。
- **软删除**：个人使用时误删可恢复；代价是底层数据继续占空间。
- **PDF 文本层优先**：不引入 OCR 和浏览器渲染，保持依赖和复杂度可控。
