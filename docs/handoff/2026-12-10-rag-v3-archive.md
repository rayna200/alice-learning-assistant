# RAG v3 存档（2026-12-10）

Branch: `feat/rag`  
Purpose: 数字人项目合并前的 RAG 个人可用版存档。

## 范围

- 知识摄取：md / txt / html / pptx / pdf
- 章 = collection，一章多文档
- L0-L5 SQLite 存储、版本、FTS5、父子索引
- 真实 BGE-M3 1024d
- dense + FTS5 + RRF + 去重
- 本地 `bge-reranker-v2-m3` int8 rerank
- 20 条校准 + 13 条 holdout
- 引用、partial/zero、追问继承
- 软删除/恢复、重试/重入库、role、library tree
- 前端知识库折叠/筛选/本次使用/管理

## 当前数据

```text
18 个 collection
188 个 active 文档
186 个可检索文档
3,611 个可检索 chunk
28 个软删除文档
2 个 artifact
1 个 PDF 已入库
```

## 运行

```bash
npm run agent
npm run dev
```

当前验证端口：

- Agent: `http://127.0.0.1:8788`
- Frontend: `http://127.0.0.1:5174`

主 worktree 的 `8787/5173` 未修改。

## 校准与测试

```bash
npm test                 # 20/20
npm run build
npm run calibrate:retrieval
npm run eval:retrieval -- --labels eval/retrieval-holdout.json
```

最新校准：

```text
threshold_full     0.55
threshold_partial  0.45
rerank_full        0.9
rerank_partial     0.15
min_term_coverage  0.2
```

## 文档

- [摄取入库 v3](../design/knowledge-ingestion-v3.md)
- [检索 v3](../design/knowledge-retrieval-v3.md)
- [知识库索引](../design/knowledge-base-v1.md)
- [共享词汇](../../GLOSSARY.md)

## 合并注意

1. 合并后的项目执行一次 `npm install`，依赖已包含 `@huggingface/transformers`、`pdfjs-dist`。
2. `data/models` 是 reranker 缓存，已 gitignore；不要提交。
3. 直连 HuggingFace 不通时使用 `HF_ENDPOINT=https://hf-mirror.com/`。
4. 主 agent 与 RAG 必须共用同一个 `data/agent-skeleton.db`；`openDb()` 会执行 `migrateKb`。
5. 合并后端口可切回 `8787/5173`；RAG 前端代理通过 `AGENT_PORT` 配置。
6. 当前 `runTurn` 不传 `node_id`，走全库；节点映射是后续独立工作。

## 已知限制

- DOCX、图片、图表、扫描 PDF 未支持。
- 本地 `qwen2.5:3b` 回答实测 20–44 秒，默认关闭；回答为抽取式。
- section-first/chapter-first 未启用；父向量已存。
- `node_mappings` 为空。
- 评测样本 33 条，仍需真实使用继续补充。
- 检索 p95 未稳定 ≤3 秒，属于可交互但非语音级实时。
