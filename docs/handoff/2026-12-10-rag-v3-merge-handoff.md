# RAG v3 → Agent 合并交接

Date: 2026-12-10  
Source worktree: `F:\football-agent-worktrees\rag`  
Branch: `feat/rag`  
Base code commit: `b4c98fa`  
Archive tag: `rag-v3-2026-12-10`（指向包含本交接文档的最终提交）

## 0. 一句话

RAG 的个人可用版已经完成：摄取、父子索引、SQLite/FTS、BGE-M3、RRF、本地 rerank、coverage 校准、引用、软删除/重入库、前端诊断都跑通了。  
合并时最需要小心的是 **数据库归属、artifact 绝对路径、模型缓存和端口**，不是检索代码本身。

## 1. 已完成范围

| 模块 | 状态 |
|---|---|
| md / txt / html / pptx / pdf 入库 | ✅ |
| 章 = collection，一章多文档 | ✅ |
| L0-L5 存储、版本、快照 | ✅ |
| 父子索引（section 父块 / chunk 子块） | ✅ |
| 真实 BGE-M3 1024d | ✅ |
| FTS5 中文 bigram | ✅ |
| dense + FTS + RRF + 跨文档去重 | ✅ |
| 本地 BGE reranker int8 ONNX | ✅ |
| coverage 校准 | ✅ |
| full / partial / zero | ✅ |
| 真实引用 + quote 校验 | ✅ |
| 追问继承 | ✅ |
| 软删除 / 恢复 / 重试 / 重入库 | ✅ |
| role = course / reference / artifact | ✅ |
| 前端知识库折叠 / 筛选 / 本次使用 / 管理 | ✅ |
| PDF 文本层解析 | ✅ |
| DOCX / OCR / 图表 | ❌ |
| section-first / chapter-first | ❌ |
| node 映射 | ❌ |

当前数据：

```text
18 个 collection
188 个 active 文档
186 个可检索文档
3,611 个可检索 chunk
28 个软删除文档
2 个 artifact
1 个 PDF
```

## 2. 运行状态

合并前当前端口：

```text
RAG Agent      http://127.0.0.1:8788
RAG Frontend   http://127.0.0.1:5174
Main worktree  8787 / 5173（未修改）
```

健康接口应包含：

```json
{
  "calibrated": true,
  "thresholds": {
    "full": 0.55,
    "partial": 0.45,
    "rerank_full": 0.9,
    "rerank_partial": 0.15
  },
  "rerank": {
    "enabled": true,
    "model": "onnx-community/bge-reranker-v2-m3-ONNX",
    "top_n": 8,
    "max_tokens": 128,
    "loaded": true
  }
}
```

## 3. 代码地图

### 3.1 RAG 核心

| 路径 | 作用 |
|---|---|
| `server/kb/schema.mjs` | schema v3、迁移、视图、FTS |
| `server/kb/store.mjs` | collection/material/version/soft delete/reingest |
| `server/kb/extract.mjs` | md/html/pptx/pdf 抽取 |
| `server/kb/ingest.mjs` | 解析→结构→切块→embedding→入库 |
| `server/kb/chunk.mjs` | 切块、词法、span |
| `server/kb/embed.mjs` | Ollama BGE-M3 provider |
| `server/kb/retrieval.mjs` | dense/FTS/RRF/去重/coverage/引用 |
| `server/kb/rerank.mjs` | 本地 BGE reranker、缓存、降级 |
| `server/providers/ollama-chat.mjs` | 可选本地 LLM（默认关闭） |
| `server/providers/mimo.mjs` | 可选 MiMo（有 key 时） |

### 3.2 Agent 接入

| 路径 | 变化 |
|---|---|
| `server/tools.mjs` | `searchMaterials` → `searchKnowledge`，支持 reranker |
| `server/agent.mjs` | 知识问题判定、追问继承、partial 回答、引用 |
| `server/mock-llm.mjs` | 路由、抽取式句子归纳、partial 文案 |
| `server/index.mjs` | 上传/树/重入库/删除/恢复 API，reranker/PDF |
| `server/db.mjs` | `openDb()` 调用 `migrateKb`（来自 RAG） |
| `client/src/agent/AgentSidebar.tsx` | 检索卡、知识库折叠、管理、本次使用 |
| `client/src/styles.css` | 知识库/管理样式 |
| `vite.config.ts` | `AGENT_PORT` / `VITE_PORT` 代理 |

### 3.3 数据与评测

| 路径 | 作用 |
|---|---|
| `data/agent-skeleton.db` | 运行时 DB（gitignore） |
| `data/artifacts/` | 原始快照（gitignore） |
| `data/models/` | reranker 模型缓存（gitignore） |
| `eval/retrieval-labels.json` | 20 条校准集 |
| `eval/retrieval-holdout.json` | 13 条 holdout |
| `scripts/calibrate-retrieval.mjs` | 生成校准记录 |
| `scripts/retrieval-eval.mjs` | 检索评测 |
| `scripts/cleanup-library.mjs` | 软删除/归类清理 |
| `scripts/rerank-bench.mjs` | rerank 本机 benchmark |

## 4. 依赖与环境

### 4.1 新增依赖

```text
@huggingface/transformers ^4.3.2
pdfjs-dist ^5
```

已有：Fastify 5、`@fastify/multipart`、`jszip`、`node-html-parser`、React 19、Vite 8。  
没有 Python 服务、没有向量数据库服务。

### 4.2 `.env`（gitignore，手动合并）

```bash
OLLAMA_HOST=http://127.0.0.1:11434
EMBEDDING_MODEL=bge-m3
EMBEDDING_DIM=1024

# 直连 HuggingFace 不通时使用
HF_ENDPOINT=https://hf-mirror.com/

# 可选；留空 = 快速抽取式回答
OLLAMA_CHAT_MODEL=
```

`OLLAMA_CHAT_MODEL=qwen2.5:3b` 曾实测 20–44 秒/2–3 句，不建议默认开启。

### 4.3 模型缓存

- `data/models` 约 561MB，已 gitignore。
- 不复制也可以，但首次 rerank 会重新下载。
- 复制后启动会本地加载；失败会自动回退 RRF 并带 `RERANK_DEGRADED`。

## 5. 合并前必须决定：数据库归属

RAG 工作区和主 worktree 是两套 `data/agent-skeleton.db`。**不要直接覆盖主库而不检查。**

### 方案 A：以 RAG 库为统一库（推荐，如果主库只是 skeleton）

适合：主 worktree 没有需要保留的对话/计划/记忆。

```powershell
# 先停掉 8787/8788 两个 agent
# 在 RAG 工作区做一次 checkpoint
node --input-type=module -e "import {DatabaseSync} from 'node:sqlite'; const db=new DatabaseSync('data/agent-skeleton.db'); db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close();"
```

然后复制：

```text
F:\football-agent-worktrees\rag\data\agent-skeleton.db
→ F:\football agent\data\agent-skeleton.db

F:\football-agent-worktrees\rag\data\artifacts\
→ F:\football agent\data\artifacts\

F:\football-agent-worktrees\rag\data\models\
→ F:\football agent\data\models\
```

**关键**：`artifacts.path` 存的是绝对路径，原值是：

```text
F:\football-agent-worktrees\rag\data\artifacts\...
```

复制到主 worktree 后要改：

```js
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('F:/football agent/data/agent-skeleton.db');
db.prepare('UPDATE artifacts SET path = replace(path, ?, ?)').run(
  'F:\\football-agent-worktrees\\rag',
  'F:\\football agent',
);
db.close();
```

不改路径的话，重入库/重建索引会找不到原始 artifact；已经 ready 的检索仍可用，但数据运维会坏。

### 方案 B：保留 RAG 工作区作为数据根

主 worktree 只合并代码，继续把 `RERANK_CACHE` 指到 RAG 的 `data/models`，或继续在 RAG worktree 跑统一服务。  
适合：主 worktree 还要独立开发，暂时不迁移数据。

### 方案 C：合并两个 DB

如果主库有必须保留的对话/计划，不要把 RAG 库覆盖过去。需要先导出 KB 相关表再导入主库，属于单独的数据迁移任务，不建议在代码 merge 同一步做。

## 6. 合并步骤

### Step 1：确认源状态

```bash
cd F:/football-agent-worktrees/rag
git status
git log -1 --oneline
git tag --list 'rag-v3*'
```

期望 clean、`b4c98fa`、`rag-v3-2026-12-10`。

### Step 2：合并代码

在目标 worktree 从 `main` 合并 `feat/rag`，或 cherry-pick `b4c98fa`。  
重点冲突文件：

- `server/index.mjs`
- `server/agent.mjs`
- `server/tools.mjs`
- `server/db.mjs`
- `client/src/agent/AgentSidebar.tsx`
- `client/src/styles.css`
- `vite.config.ts`
- `package.json`

合并后确认 `server/kb/` 整个目录存在。

### Step 3：安装依赖

```bash
npm install
```

### Step 4：迁移数据

按第 5 节选择 A/B/C。  
如果使用主库，`openDb()` 会自动执行 `migrateKb`，把 schema 升到 v3（`role`、`deleted_at`）。

### Step 5：环境与端口

合并后建议统一：

```bash
AGENT_PORT=8787
VITE_PORT=5173
HF_ENDPOINT=https://hf-mirror.com/
```

如果主服务已有 `AGENT_PORT`，不要重复设置。`vite.config.ts` 会按 `AGENT_PORT` 代理 `/api`。

### Step 6：验证

```bash
npm test
npm run build
npm run eval:retrieval -- --labels eval/retrieval-holdout.json
```

然后检查：

1. `/api/health`：`calibrated:true`、`rerank.loaded:true`
2. 提问“什么是 RAG？”：full + 引用 + 检索卡
3. 提问“RAG 的商业模式是什么？”：partial + 缺口 + 引用
4. 提问“红烧肉怎么做？”：zero，不编造
5. 展开知识库：只显示 186 个可检索文档；artifact 不参与
6. 管理菜单：重试/删除（软删除）
7. PDF 文档可被检索

## 7. API 面

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/materials` | 上传，支持 `collection`/`source_folder` |
| GET | `/api/materials` | active 文档 |
| GET | `/api/library/tree` | collection → documents |
| GET | `/api/materials/:id/tree` | 父子结构 |
| POST | `/api/materials/:id/reingest` | 重试/重新入库 |
| PATCH | `/api/materials/:id` | role |
| DELETE | `/api/materials/:id` | 软删除 |
| POST | `/api/materials/:id/restore` | 恢复 |
| POST | `/api/retrieval/preview` | 检索诊断 |
| POST | `/api/units/:id/turns` | 完整回合 |

## 8. Schema v3 变化

- `materials.role`：`course / reference / artifact`
- `materials.deleted_at`：软删除
- `KB_SCHEMA_VERSION=3`
- 迁移：`migrateKb()` 自动补列
- 检索统一过滤：`deleted_at IS NULL AND role <> 'artifact'`
- 父子索引：`sections` / `chunks` / `section_embeddings` / `chapter_embeddings`
- 校准：`calibrations` 最新记录生效

## 9. 评测结果

- 校准集：20/20
- holdout：13/13
- Recall@6：1.0
- 引用准确率：1.0
- 测试：20/20
- build：通过

小样本说明：33 条不是统计保证；holdout 有标签修订。真实使用后继续补充问题。

## 10. 性能与限制

- rerank：约 0.9–2.6s；缓存命中 0ms
- 总检索：约 1.3–4.7s，受 CPU 负载/散热影响
- p95 没有稳定 ≤3s；不是语音级实时
- 本地 3B LLM 回答 20–44s，默认关闭
- DOCX / OCR / 图表未支持
- section-first / chapter-first 未启用
- node 映射为空，agent 走全库

## 11. 回滚

- `RERANK_ENABLED=0`：关闭 rerank，回退 RRF
- 删除最新 `calibrations` 行：回到未校准阈值
- Git：`git checkout b4c98fa` 或切换回 tag
- 数据：切回合并前的 DB 备份
- 不需要删除 `data/models`；关闭 rerank 后不会加载

## 12. 合并后第一优先级

1. 确认统一 DB 和 artifact 路径
2. 确认 `/api/health` 的 calibration/rerank
3. 跑 5 个真实问题，核对引用来源
4. 再把 RAG 的 UI 与主 agent 的侧边栏合并
5. 最后再接语音/TTS 或本地生成模型
