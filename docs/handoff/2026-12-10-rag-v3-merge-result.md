# RAG v3 → Agent 合并结果

Date: 2026-12-10  
Source: `F:\football-agent-worktrees\rag`（`feat/rag`, tag `rag-v3-2026-12-10`）  
Target: `F:\football agent`（`feat/merge-rag-v3`）  
Merge commit: 见 `git log --oneline --decorate` 的 `feat/merge-rag-v3` 顶部提交

## 0. 一句话

RAG v3 的入库、父子索引、SQLite/FTS、BGE-M3、RRF、本地 rerank、coverage、引用、软删除/重入库、知识库 UI 已经和主 worktree 的真实出题/DeepSeek 评分/TTS/流式 Agent 合并成一套代码、一套 DB。旧的 `server/kb.mjs` / `server/embeddings.mjs` 已删除，RAG v3 的 `server/kb/*` 是唯一知识库实现。

## 1. 数据归属

采用方案 A：以 RAG 库为统一库。

- 主库备份：`data/agent-skeleton.db.bak-before-rag-merge`（合并前快照）。
- 统一库：从 RAG worktree 复制并 checkpoint；`openDb()` 自动补建 quiz 表。
- `data/artifacts/`（310MB，216 个 artifact）与 `data/models/`（561MB reranker 缓存）已复制。
- `artifacts.path` 已从 `F:\football-agent-worktrees\rag` 改写为 `F:\football agent`。
- 旧 `data/materials/` 保留未动；新上传走 `data/artifacts/`。

统一库规模：19 collections、188 active 文档、186 可检索文档、3668 chunks、schema v3；`role=artifact` 2 个（`_FACT_AUDIT`、`_PLAN`），不参与检索。

## 2. 代码整合

| 模块 | 处理 |
|---|---|
| `server/kb/*` | 全量引入 RAG v3；唯一 KB 实现 |
| `server/kb.mjs` / `server/embeddings.mjs` | 删除（旧简单 KB） |
| `server/db.mjs` | 保留 Agent/quiz 表与 CRUD；删除旧 materials/chapters/sections/chunks/chunk_embeddings schema；`openDb()` 调 `migrateKb`；`getChunksByIds` 改为 RAG 视图 join |
| `server/index.mjs` | RAG KB 路由 + 主 worktree 的 quiz/TTS/SSE/plan 路由合并；上传改异步 ingest worker；health 暴露 calibrated/rerank |
| `server/agent.mjs` | 主 worktree 的 quiz 状态机 + RAG 的 needsKnowledge、追问继承、coverage/zero/partial、引用、retrieval meta |
| `server/tools.mjs` | `searchMaterials` 改为 `searchKnowledge` 包装，返回 RAG 结果对象 |
| `server/quiz.mjs` | 适配 RAG hits（`.hits`）+ RAG chunk join；出题/评分逻辑不变 |
| `server/mock-llm.mjs` | 保留真实出题/评分文案；加入 RAG 抽取式材料回答与 coverage 文案；移除 web fixture 兜底 |
| `client/src/agent/AgentSidebar.tsx` | 主 worktree 的 dock/quiz/plan UI + RAG 知识库折叠/筛选/管理/本次使用 + 检索诊断；artifact 从知识库视图隐藏（186） |
| `package.json` | 保留 RAG 依赖（transformers/jszip/node-html-parser/pdfjs-dist）；删除 pdf-parse（旧 KB 删除后不再使用） |
| `vite.config.ts` | 使用 `AGENT_PORT` / `VITE_PORT` |
| `.env.example` | 增加 RERANK_*、HF_ENDPOINT、OLLAMA_CHAT_MODEL |

## 3. 合并中做的修正

- `freshDb()` 同时删除 `-wal` / `-shm`，避免 WAL 残留把旧数据带回来。
- PDF 抽取去掉 pdfjs 文本项里的控制字符（`\x01` 等），修复 rerank 对 PDF chunk 打分异常低的问题；已重入库 PDF。
- 健康接口同时返回顶层与 `retrieval.*` 的 calibrated/thresholds/rerank，兼容 handoff 检查。
- 知识库 UI 过滤 `role=artifact`；检索本来就排除。
- `migrateKb()` 会识别旧 quiz 时代的 `chapters/sections/chunks/chunk_embeddings`（没有 `document_version_id`）并丢弃这些不兼容表，再建 v3 schema；旧 materials 继续走 v0 迁移。
- 软删除的文档再次上传同 hash 时自动恢复，不再卡在“已存在但不可见”。
- 活跃测验题在来源 chunk 被重入库删除后会被判 stale：清空 active question、标记 session stale，并提示重新出题。

## 4. 验证结果（2026-12-10）

| 项 | 结果 |
|---|---|
| `npm test` | 20/20 通过 |
| `npm run build` | 通过 |
| `npm run eval:retrieval -- --labels eval/retrieval-holdout.json` | 13/13；Recall@6 1.0；citation 1.0；partial 1.0；material_out zero 1.0；p50 2329ms |
| `/api/health` | `calibrated:true`；thresholds 0.55/0.45/0.9/0.15；`rerank.loaded:true` |
| “什么是 RAG？” | full + 3 引用 |
| “RAG 的商业模式是什么？” | partial + 缺口 + 3 引用 |
| “红烧肉怎么做？” | zero + 0 引用，不编造 |
| 真实测验 | MiMo 生成 5 题，active_question + source_label；DeepSeek 评分 4/5 full，进入下一题 |
| PDF | 重入库后 4 chunks、embedding ready；`AI学习助手RAG系统` full，检索命中 PDF |
| `scripts/agent-smoke.mjs` | 通过 |
| `scripts/agent-mode-smoke.mjs` | 通过 |
| `scripts/agent-http-smoke.mjs` | 通过 |
| `scripts/recording` 相关 | 未改 |

## 5. 运行

```bash
npm install
npm run agent        # http://127.0.0.1:8787
npm run dev          # http://127.0.0.1:5173
```

需要 Ollama + `bge-m3`；rerank 模型缓存已在 `data/models`。`LLM_MODE=mimo` 时 explain/chat 走 MiMo；`OLLAMA_CHAT_MODEL` 为空时关闭本地 chat。评分需要 `DEEPSEEK_API_KEY`；出题需要 MiMo key。

## 6. 仍有限制

- rerank 约 1.3–1.9s；总检索约 1.9–3.0s，不是语音级实时。
- PDF 只做文本层；DOCX、OCR、图表未支持。
- section-first / chapter-first、node 映射未启用；`node_mappings` 为空。
- 软删除/恢复没有 UI 恢复入口（API 已有）；artifact 不在知识库 UI 显示。
- 外部联网仍延期（ADR-0001）。

## 7. 回滚

- Git：回到 `feat/merge-rag-v3` 合并前提交，或 `git checkout main`（合并未提交前）。
- 数据：用 `data/agent-skeleton.db.bak-before-rag-merge` 覆盖统一库，并恢复旧 `data/materials/` 流程。
- 关闭 rerank：`RERANK_ENABLED=0`，检索回退 RRF。
