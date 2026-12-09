# 知识库交接文档（2026-12-09）

## 0. 一句话状态

上传入口已经有了：PDF / md / txt / HTML 可以拖进侧边栏、落盘、去重、列状态。
**但知识库的核心还没有做**：PDF 解析、章/节切分、chunk、embedding、检索、节点映射都还没接；Agent 的 `search_materials` 目前仍用 `server/fixtures.mjs` 的假数据，不会检索你上传的文件。

所以准确说法是：现在有一个"文件仓库"，还不是"知识库"。

## 1. 先读哪些文件

### 设计与规划

- `docs/design/current-v3.md` — 当前 LOCKED 的语音/学习 UI 合同。
- `docs/design/agent-infrastructure-v1.md` — Agent 运行时 DRAFT（四层存储、工具、回合管线、决策记录 D-001..D-032）。
- `docs/review/2026-12-08-v3-eng-review.md` — v3 工程审查与本机硬件基线。
- `openspec/changes/add-continuous-voice-input/` — 连续语音输入的 proposal/spec/design/tasks。
- `docs/handoff/2026-12-09-knowledge-base-handoff.md` — 本文档。

### 代码（知识库相关）

- `server/index.mjs` — `POST /api/materials`、`GET /api/materials`、上传落盘/去重。
- `server/db.mjs` — SQLite schema；`materials` 表与 insert/list/findByHash。
- `client/src/agent/AgentSidebar.tsx` — 侧边栏"知识库"拖拽区与文件列表。
- `client/src/styles.css` — `.agent-dropzone` 等样式。
- `server/agent.mjs` — Agent 回合；`search_materials` 工具调用仍在 fixture 上。
- `server/tools.mjs` — 工具实现；`searchMaterials` 目前只查 `server/fixtures.mjs`。
- `server/fixtures.mjs` — 假材料（RAG/Agent/记忆/评估等）。
- `server/providers/mimo.mjs` — MiMo LLM adapter（explain/chat 已接通）。

## 2. 产品与范围

爱丽丝是中文优先的二次元 AI 学习搭子；当前目标是让她的"大脑"成为薄学习 Agent：
- 材料优先、联网兜底；
- 会选阶段：讲解 / 检查 / 测验 / 复习 / 计划；
- 记得上次卡点、当前学习计划、掌握度；
- 复杂回合可等约 5s，但先给 preface/流式反馈；
- UI 主画面是数字人，计划/记录/来源在侧边栏。

知识库的用户决策（已确认）：

| ID | 决策 |
|---|---|
| KB-001 | 语料是多份材料，约 40 章，结构清晰 |
| KB-002 | PDF 以正文为主；不做图片/公式结构化，扫描件不做 OCR |
| KB-003 | 按文件导入；支持批量、分次导入 |
| KB-004 | 引用粒度到"节" |
| KB-005 | 一个文件 = 一章；章标题稳定（PDF 大纲/首标题/文件名，可手改） |
| KB-006 | 侧边栏显示"材料 → 章 → 节"的浏览/状态 |
| KB-007 | 重导入/文件更新标 stale；不保留旧版本全文 |
| KB-008 | 知识库全局共享；计划/记录随当前对话 |
| KB-009 | 点击引用打开侧边栏对应节；视觉高亮为主，口头可选 |
| KB-010 | 高置信度映射自动接受并留审计；低置信度/stale 才人工复核 |

与 Agent 相关的决策：

| ID | 决策 |
|---|---|
| D-005 | RAG/联网是工具；材料优先，联网兜底并标来源 |
| D-013 | 材料 PDF/md/txt/HTML，约 40 章，分次导入 |
| D-018 | 只支持文本型 PDF，不做 OCR |
| D-019 | 存储四层：learner_profile → conversation → learning_unit → turn |
| D-029 | trace 存结构化工具调用/决策 + 30 天调试载荷 |
| D-030 | 大产物存 `data/artifacts/`，DB 只存元数据 |
| D-031 | 对话/单元/回合长期；artifacts 14 天；debug 30 天；音频不落盘 |

## 3. 已经实现的东西

### 3.1 上传 API

`server/index.mjs`：

- `POST /api/materials`：multipart；`@fastify/multipart`；
- 单文件上限 30MB，一次最多 40 个文件；
- 允许 `.pdf`、`.md`、`.txt`、`.html`、`.htm`；
- 文件保存到 `data/materials/<id>-<safeName>`；
- SHA-256 内容哈希去重；重复文件返回 `duplicate: true`，不重复写盘；
- md/txt/html → `status = ready`，记录 `text_chars`；
- PDF → `status = pending`（只是落盘，尚未解析）；
- `GET /api/materials`：返回文件列表（id/title/filename/format/size/status/text_chars/created_at）。

### 3.2 SQLite `materials` 表（最小版）

`server/db.mjs` 里：

```text
materials(
  id, title, filename, format, size_bytes,
  status ∈ (ready, pending, failed),
  text_chars, content_hash UNIQUE, stored_path, created_at
)
```

注意：这是为上传入口临时加的最小表；还不是完整知识库 schema，没有 chapters/sections/chunks/embeddings/node_mappings。

### 3.3 UI

`client/src/agent/AgentSidebar.tsx`：

- 侧边栏顶部"知识库"卡片；
- 虚线拖拽区：拖入或点击选择，多选；
- 列表显示文件名、状态（已接收/待解析/失败）、大小；
- 页面加载时 `GET /api/materials`。

真实 Alice VRM + 侧边栏：`http://127.0.0.1:5173`。
纯 Agent 调试台：`http://127.0.0.1:8787/agent`。

### 3.4 已验证

- md 上传：`ready`，`text_chars` 有值；
- PDF 上传：`pending`；
- 重复 md：`duplicate: true`；
- 测试文件已清理（`drag-test.md` / `drag-test.pdf`）。
- MiMo adapter：`LLM_MODE=mimo`，`mimo-v2.6-flash` 已跑通；explain/chat 走 MiMo，plan/review/quiz/check 仍 mock；失败回退 mock。

## 4. 还没有实现（知识库核心）

1. **PDF 文本抽取**：没有解析器；`pending` 只是"已落盘"。
2. **章/节结构**：没有 chapters/sections 表；无法引用到"节"。
3. **chunk**：没有切分；没有稳定 chunk ID。
4. **embedding**：没有 bge-m3；没有 `chunk_embeddings`。
5. **检索**：`server/tools.mjs` 的 `searchMaterials` 只查 `fixtures.mjs`；上传文件不参与问答。
6. **节点映射**：没有 10 个概念节点的映射、置信度、复核队列。
7. **知识库树**：侧边栏只有扁平文件列表，没有"材料 → 章 → 节"。
8. **重导入/stale**：没有实现；当前重复文件直接跳过。
9. **批量进度/重试**：上传是同步请求；没有逐文件进度、失败重试、断点。
10. **删除/重新解析**：没有 UI/API。
11. **检索评测**：没有 5/5/5 标注集、节级引用正确率、映射准确率。
12. **OCR/图表/公式**：明确不做。

## 5. 目标知识库模型（建议）

当前还没有 `chapters` 表；只有 `materials` 文件记录。目标上"一个文件 = 一章"（material 与 chapter 1:1），但建议新增 chapter 实体，未来一个文件多章不用重做结构。

```text
materials          一个上传文件
  └── chapters     一章；当前 1:1，未来可 N:1
        └── sections   节；引用粒度
              └── chunks   检索单位，500-800 token，15% overlap
                    └── chunk_embeddings   bge-m3 1024 维
node_mappings       chunk/section → 概念节点（10 个节点）
ingest_runs         一次导入/重解析的状态、错误、统计
artifacts           原始文件、解析产物、网页缓存等大对象（内容寻址）
```

关键字段建议：

- `chapters`：material_id、title、ordinal、heading_path、page_start/end、status。
- `sections`：chapter_id、title、ordinal、heading_path、page_start/end。
- `chunks`：section_id、ordinal、text、token_count、content_hash、chunker_version、normalization_version。
- `chunk_embeddings`：chunk_id、model、dim、vector、updated_at。
- `node_mappings`：node_id、chunk_id/section_id、confidence、source、status（auto/confirmed/stale）、revision。
- `ingest_runs`：material_id、status、started/ended、error、stats_json。

稳定 ID：内容哈希包含 `material_id + chapter/section path + canonical text + chunker_version + normalization_version`；未变节 ID 不变，变化节标 stale。

## 6. 下一步任务（建议顺序）

### M2-1 PDF 解析与结构

- 选文本型 PDF 解析器（Day 0 验证中文抽取质量，不锁库版本）。
- 抽取正文；去页眉页脚/页码/重复断行；编码归一。
- 章标题：PDF 大纲 → 首个标题 → 文件名；允许手动改。
- 节标题：按字体/大纲/编号规则识别；无法识别时按段落+长度切，但节级引用会退化。
- 一个文件 = 一章；写入 `chapters`/`sections`。
- 失败文件标 `failed`，可重试；扫描 PDF 明确拒绝（`UNSUPPORTED_SCANNED_PDF`）。

### M2-2 分块与存储

- 按节边界切 chunk：500-800 token，15% overlap。
- canonicalize：NFC、CRLF→LF、去行尾空白、折叠 3+ 空行。
- chunk 内容哈希 + chunker_version + normalization_version。
- 重导入：未变节保持 chunk ID；变化节 stale；不静默改映射。
- 事务：embedding 在事务外，material+chapters+sections+chunks 一个事务。

### M2-3 Embedding 与索引

- bge-m3 via Ollama（1024 维）；当前机器未安装 Ollama，需要 `winget install Ollama.Ollama` + `ollama pull bge-m3`。
- 批量 embedding；记录 model/dim。
- 40 章约 1-2k chunk：先精确 cosine + 中文 bigram 关键词；benchmark 后再决定 sqlite-vec/LanceDB。
- 不提前上重向量库。

### M2-4 检索与引用

- `search_materials(query, node_id?, top_k=6)` 从 SQLite 检索，不再查 fixtures。
- 检索顺序：节点 chunk → 全材料 → 覆盖率判断。
- 返回 chunk + material/chapter/section/page（page 可选）+ quote。
- 覆盖率分支：full → 引用；partial → 让用户缩小问题；zero → "这份资料没讲" + 通用知识/联网选项。
- 追问继承上一轮 chunk；"为什么？" 不按字面检索。
- 引用点击打开侧边栏对应节。

### M2-5 节点映射

- 10 个概念节点（`concept-map.yaml`）；按节点 title+summary 与 chunk/section embedding 相似度生成候选。
- 高置信度自动接受 + 审计；低置信度/stale 进复核队列。
- 映射状态在知识库树可见；重导入触发 stale。
- 不静默改指向。

### M2-6 知识库 UI

- 侧边栏"知识库"从扁平文件列表升级为：材料 → 章 → 节树；状态、chunk 数、映射状态。
- 上传进度/重试/删除/重新解析。
- 映射复核队列。
- 引用点击定位到节。

### M2-7 评测

- 检索 5/5/5 + hard negatives；节级引用正确率；覆盖诚实。
- 导入成功率；重导入稳定性；映射准确率。
- 40 章批量导入验收。

## 7. 环境与配置

本机：

- Windows 11 x64；i5-13500H（12C/16T）；16GB RAM；Intel Iris Xe（无 NVIDIA）；F: 191GB 空闲。
- Node 24.21.0；npm 11.19.0；Python 3.13.17；Edge 已安装。
- Ollama **未安装**；`bge-m3` 未拉取；ffmpeg 未安装。
- `better-sqlite3` 未使用；当前 skeleton 用 Node 内置 `node:sqlite`。

`.env`（已 gitignore；不要提交）：

- `LLM_MODE=mimo`
- `MIMO_BASE_URL=https://api.xiaomimimo.com/v1`
- `MIMO_CHAT_MODEL_FAST=mimo-v2.6-flash`
- `MIMO_CHAT_MODEL_STRONG=mimo-v2.6-pro`
- `MIMO_API_KEY=***`（已配置；因为曾在聊天/截图出现，建议轮换）
- `MIMO_ASR_KEY` / `MIMO_ASR_ENDPOINT` 空；`MIMO_ASR_MODEL=mimo-v2.5-asr`
- `DEEPSEEK_API_KEY` 空
- `BREEZE_API_KEY` / `BREEZE_VOICE_ID` 已配置

Git：

- 本地 `main` 领先 `origin/main` **3 个提交**：
  - `3c5e7b7 docs: lock v3 design and add agent infrastructure draft`
  - `489f5b4 docs(openspec): propose continuous voice input change`
  - `dbc07b3 feat: scaffold agent runtime with server, tools, and sidebar`
- **本文档本身还未提交**；写完后会多一个 docs commit。
- 切工作区前：`git push` 或复制整个目录。
- `.env`、`data/`、`dist/`、`graphify-out/` 不在 git 中。

## 8. 运行与验证

```bash
npm install
npm run stack        # agent 8787 + Vite 5173
npm run build
node scripts/agent-http-smoke.mjs
node --env-file-if-exists=.env scripts/check-mimo.mjs
```

上传测试（服务已启动）：

```bash
curl -F "files=@path/to/chapter.md" http://127.0.0.1:8787/api/materials
curl http://127.0.0.1:8787/api/materials
```

注意：

- ZCode 内置浏览器对文件选择器支持有限；拖拽/选文件建议用普通 Edge/Chrome 打开 5173。
- `npm run stack` 的后台进程可能随会话结束停止；长期开发在终端里跑。
- 端口冲突时先关旧进程。

## 9. 已知问题 / 坑

1. **上传文件不参与问答**：`search_materials` 仍查 fixtures；这是下一步最关键的一刀。
2. **PDF 只是 pending**：没有解析，不代表可检索。
3. **`materials` 表是最小版**：没有章节/节/chunk；不要把它当最终 schema。
4. **一个文件=一章**：当前 1:1；保留 chapter 实体，别把章节信息塞进 filename。
5. **MiMo 延迟**：explain 实测约 6.1s（632 tokens），超过 5s 预算；接语音前要压 prompt/输出或调预算。
6. **MiMo 只接 explain/chat**：plan/review/quiz/check 仍 mock。
7. **ASR/DeepSeek 未接**：语音转写和测验评分还不可用。
8. **`node:sqlite` vs better-sqlite3**：skeleton 用内置 SQLite；正式实现可继续用，也可迁移 better-sqlite3（Node >=22 兼容）。
9. **上传无鉴权**：本地 skeleton；正式实现要加 per-run token/Origin。
10. **测试文件已清理**：如果侧边栏还显示 `drag-test.*`，刷新页面即可。

## 10. 新工作区交接检查清单

- [ ] `git pull`/`git push`，确认 3 个本地提交可见；或复制整个 `F:\football agent`。
- [ ] 手动复制 `.env`（gitignored）；建议轮换 MiMo key。
- [ ] 如需已有上传文件/DB：复制 `data/`；否则重新上传。
- [ ] `npm install`。
- [ ] 安装 Ollama，`ollama pull bge-m3`（PDF/检索前必须）。
- [ ] `npm run stack`，确认 5173 真实 Alice + 侧边栏、8787 调试台。
- [ ] `check-mimo` 验证主 LLM；上传一个 md + 一个 PDF，确认 `ready/pending`。
- [ ] 读 KB-001..KB-010，决定 PDF 表格/公式处理方式。
- [ ] 用同一 6 条框架写 `docs/design/knowledge-base-v1.md`：问题定义 → 用户可感知变化 → 影响范围 → 决策记录 → 存储规范化 → 最简导入/检索管线（Mermaid）。

## 11. 还没定的问题（需要用户拍板）

1. PDF 里的表格：按纯文本抽取（不保结构），还是直接忽略？公式/图片默认忽略。
2. PDF 解析器选型：Day 0 测中文正文抽取质量；不锁库版本。
3. 节标题识别失败时：按段落切，还是让用户手动标节？
4. chunk 大小/overlap：500-800 token / 15% 是否接受？
5. 向量索引：40 章先精确 cosine，benchmark 后再上 sqlite-vec/LanceDB，是否接受？
6. 映射复核：高置信度自动接受 + 审计；低置信度/stale 人工复核，阈值怎么定？
7. 上传限制：30MB/文件、40 文件/批是否够？
8. 是否需要"删除材料/重新解析"UI（建议要）。
