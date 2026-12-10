# 真实知识库 + 5 题出题/评分设计 v1（Implemented）

Status: **CURRENT — 已实现并通过验收；2026-12-10 合并 RAG v3**（不是待评审草案）
Scope: 把 `search_materials` 接到真实上传材料；每次学习现场生成 5 道业务/产品视角题；评分落地；不动 agent harness（谁调用工具、怎么决策）。
Related:
- `docs/design/current-v3.md` — 锁定的语音/学习 UI 合同；本文件不修改它。
- `docs/design/agent-runtime-spec-v1.md` — 当前 agent 实现。
- `docs/design/knowledge-ingestion-v3.md` / `knowledge-retrieval-v3.md` — RAG v3 入库与检索。
- `openspec/changes/add-knowledge-base-pipeline/` — 知识库 proposal/spec。
- `docs/review/2026-12-10-grounded-quiz-acceptance.md` — 验收记录。
- `docs/adr/0001-defer-external-supplement.md` — 外部补充链路延期记录。

> 本文件是设计稿。标 **Grill** 的地方需要用户确认；确认后再变成 OpenSpec change 和实现任务。

## 0.1 用户已拍板（2026-12-10）

| 决策 | 结果 |
|---|---|
| 第 5 种题型 | **验证指标**（概念/业务运用/取舍权衡/成本风险/验证指标） |
| 5 题范围 | **每次 20 分钟学习会话 5 道**；会话开始一次性生成并校验，逐题作答 |
| 来源可见性 | **答题前只显示材料/章/节标签，答题后显示引文** |
| 检索路线 | **bge-m3 + 词法 hybrid**；Ollama 0.40.21 与 bge-m3 已确认在本机可用 |
| 评分 | **DeepSeek Flash 独立评分**；用户提供 API key/model；不回退 MiMo |
| 评分一致门槛 | **总体 band ≥6/10；模型实际评的 8 题 ≥6/8；跳过 2/2；长期目标 80%** |
| 10 个标准答案的裁判 | **本地 Ollama `qwen2.5:7b`**（用户选择；本机拉取中；独立于 DeepSeek/MiMo） |
| 外部补充 | **延期**；已记录 ADR-0001 |
| Agent harness | **本迭代不改**；只保留未来迁移方案 |

## 0.2 前置 / 阻塞（2026-12-10 实测）

| 项 | 状态 | 影响 |
|---|---|---|
| Ollama | ✅ 0.40.21 已安装 | 可用 |
| `bge-m3` | ✅ 已拉取（1.2GB） | hybrid 检索可用 |
| `pdfjs-dist` | ✅ 5.x 已安装；Node 24/Windows 验证 | PDF 文本层抽取可用（无 OCR） |
| `DEEPSEEK_API_KEY` | ✅ 已写入并验证：`deepseek-flash` 返回合法 JSON | 评分可用 |
| `qwen2.5:3b` 裁判 | ✅ 已安装（interim） | 可做 3b 验收；结果见验收记录 |
| `JUDGE_BASE_URL / JUDGE_API_KEY / JUDGE_MODEL` | ✅ 已配置：`qwen3.8-max` @ qianwen compatible-mode | 正式验收已通过 |
| `qwen2.5:7b` 裁判 | ⏹ 已停止拉取（改用 API 裁判） | 不再使用 |

> DeepSeek key 请直接写入 `.env`，不要把 key 发到聊天里；没有 key 时评分返回 `SCORE_UNAVAILABLE`，不写 attempt。

## 0.3 实现状态（2026-12-10，RAG v3 已合并）

已接上真实链路：

- 上传 → RAG v3 async ingest（md/txt/HTML/pptx/PDF 文本层）→ 章/节父子索引 → bge-m3 embedding → FTS5 bigram → dense+FTS RRF → 本地 BGE reranker → 校准 coverage。
- `search_materials` 返回 RAG v3 结果 `{coverage, hits, sections, citations, warnings, meta}`；fixtures/web 兜底已移除；无材料/zero 时失败关闭。
- 5 题生成（MiMo pro）+ 5 类型 + source_chunk_ids + answer_key/rubric + validator。
- DeepSeek 独立评分 + band/missing_points/feedback + quiz_attempts；trace 不含 answer_key/internal。
- Agent/UI：模式 → 答题 → 评分 → 下一题；低分补讲 + 计划提议；来源标签；答题中状态；知识库折叠/管理；检索诊断面板。

验收：**PASSED（Qwen3.8-max 裁判）**。10 题题型 9/10、理解 10/10；10 答案总体一致 9/10、模型 7/8、跳过 2/2；详见 `docs/review/2026-12-10-grounded-quiz-acceptance.md`。残余 2 条边界建议人工抽检（题型 1 题、评分 1 题）。

## 0. 一句话

**知识库是唯一事实来源；出题从材料现场生成；评分独立；agent 仍由程序调用工具。**

用户可感知的变化：

1. 上传材料后，问“什么是 RAG”时，引用来自你的文件，而不是 fixtures。
2. 进入测验，爱丽丝现场出 5 道题，1 道 1 道问；每题都能看到来源（材料/章/节）。
3. 题目按业务/产品视角考，不考代码/API/数据库实现。
4. 答完由独立评分模型给分、缺什么点、下一题；答错补讲并提议改计划。
5. 材料没讲就明确说“材料里没讲”，不偷偷联网、不拿 fixtures 冒充。

## 1. 目标 / 非目标

### 1.1 目标

- **真实检索**：`search_materials` 从 SQLite 的 chunks 检索，返回节级引用；不再读 `server/fixtures.mjs`。
- **真实出题**：每次 20 分钟学习会话生成 5 道题，5 种题型各 1 道；题目、answer_key、rubric、来源一起生成并校验。
- **可溯源**：每道题至少 1 个 `source_chunk_id`；答题前显示来源标签，答题后显示来源引文。
- **业务/产品视角**：题目问客户问题、业务决策、取舍、成本风险、验证指标；禁止代码/API/SQL/参数名这类程序员视角。
- **评分落地**：DeepSeek Flash 独立评分；输入 answer_key + 锚点 + 来源 chunks；输出分数、band、missing_points、feedback。
- **两条验收规则**：
  - 题：抽 10 道，至少 8 道题型正确，至少 8 道必须真正理解内容才能答，不能靠背诵。
  - 分：10 个标准答案（全对/半对/跑题/跳题），判分模型与人工至少 6 个一致；不一致先讨论，再改标准重跑。
- **不动 harness**：仍然由 `runTurn` 程序化判断和调用工具；模型不选工具、不自由规划。

### 1.2 非目标（本迭代不做）

- 外部补充链路：不联网、不抓网页、不做 web 搜索兜底；只记录，后续再补（ADR-0001）。
- OCR / 扫描 PDF / 图片 / 公式结构化。
- 通用 agent harness / 自由工具循环 / 多 agent。
- 自动 mastery 更新；mastery 仍由用户手动确认。
- 替换 MiMo 主 LLM；出题可用 MiMo，评分必须独立。
- 云端向量服务；本机使用 Ollama `bge-m3`（已安装），不引入外部向量库。

## 2. 关键决策（推荐值）

| ID | 决策 | 状态 |
|---|---|---|
| DQ-001 | 知识库是唯一材料来源；`search_materials` 不读 fixtures | ✅ 已确认 |
| DQ-002 | **bge-m3 向量 + 词法 hybrid**；Ollama/bge-m3 已在本机可用；Ollama 不可用时退回词法 | ✅ 已确认 |
| DQ-003 | 5 道题按 **20 分钟学习会话**生成，不是每个上传文件固定 5 道 | ✅ 已确认 |
| DQ-004 | 5 道题五种不同题型：概念、业务运用、取舍权衡、成本风险、**验证指标** | ✅ 已确认 |
| DQ-005 | 5 道题在会话开始时一次性生成并校验，逐题展示/作答 | ✅ 已确认 |
| DQ-006 | 答题前显示来源标签（材料/章/节），答题后显示来源引文；不提前发 answer_key/rubric | ✅ 已确认 |
| DQ-007 | 出题用 MiMo `MIMO_CHAT_MODEL_STRONG`；评分用 DeepSeek Flash；评分不回退 MiMo | ✅ 已确认；DeepSeek key 待写入 `.env` |
| DQ-008 | 总体 band ≥6/10；模型实际评的 8 题 ≥6/8；跳过 2/2；长期 80% | ✅ 已确认 |
| DQ-009 | 外部补充链路延期；`search_web` 禁用，不静默兜底 | ✅ 已确认 |
| DQ-010 | agent harness 本迭代不改；只保留未来迁移方案 | ✅ 已确认 |
| DQ-011 | 10 个标准答案由**本地 Ollama `qwen2.5:7b`**裁判；必须独立于 DeepSeek/MiMo | ✅ 已选型；模型拉取中 |

## 3. 端到端流程

```mermaid
flowchart TD
    U["上传材料<br/>PDF/md/txt/HTML"] --> P["解析 + 归一化"]
    P --> S["章/节结构"]
    S --> C["chunk 500-800 token / 15% overlap"]
    C --> Q["用户提问或进入测验"]
    Q --> R["search_materials<br/>真实 chunk + 节级引用"]
    R --> G["生成 5 道题<br/>type + answer_key + rubric + source"]
    G --> V["校验：5 类型 / 来源 / 非背诵 / 非代码"]
    V -->|通过| A["逐题展示 + 作答"]
    V -->|失败| E["修复 1 次；仍失败则明确报错，不伪造题目"]
    A --> SC["DeepSeek 独立评分<br/>band + missing_points + feedback"]
    SC --> F["反馈 + 来源引文"]
    F -->|答错| T["补讲材料 + 提议改计划"]
    F -->|下一题| A
    T --> N["下一题 / 小结"]
```

程序化调用顺序（本迭代不变）：

1. `runTurn` 加载 unit/session/context。
2. 需要资料 → `search_materials(query, node_id, top_k)`。
3. 需要出题 → `generate_quiz(session_id, node_id, source_chunks)`（内部调用 MiMo）。
4. 用户作答 → `score_answer(question_id, answer)`（内部调用 DeepSeek）。
5. 低分 → `search_materials` 补讲 + `update_plan` + `remember`。
6. 写 `turn/messages/tool_calls/turn_events/quiz_attempts`。

## 4. 知识库

### 4.1 文件与解析

- 支持 `.pdf`、`.md`、`.txt`、`.html`、`.htm`；仍是一个文件 = 一章（chapter 1:1）。
- **PDF**：使用 `pdfjs-dist@5`（`server/kb/extract.mjs` 的 `pdfToMarkdown`），逐页抽取文本并去掉控制字符；已在 Node 24 / Windows x64 用中文/英文 PDF 验证。只做文本层；扫描件 → `PDF_NO_TEXT`，不做 OCR。
- PDF 只做文本型；抽取文本长度低于阈值（如每页 < 50 字符）→ `failed: TEXT_PDF_REQUIRED`；不做 OCR。
- md/txt：UTF-8 归一化；HTML 去标签；保留段落与标题层级。
- 上传状态：`ready`（解析+chunk 成功）、`pending`（已存但未解析）、`failed`（明确错误码）。
- 重复文件按 SHA-256 去重；同 hash 返回 `duplicate: true`，不重复解析。
- 文件内容哈希变化时，删除旧 chapters/sections/chunks 并重建；旧 quiz session 标 `stale`，不静默复用（v1 可先只做“重建 + 旧 session 不可继续”）。

### 4.2 章 / 节结构

- 一个文件 = 一个 chapter；chapter 标题优先：PDF 大纲/首个一级标题 → 文件名。
- section 识别优先级：
  1. Markdown `#/##/###`；
  2. HTML `<h1>-<h3>`；
  3. 编号标题：`第X章`、`X.Y`、`一、`、`（一）`；
  4. 无法识别 → 按段落块切 section（标题“第 N 段”），或整篇一个 section“全文”。
- 引用粒度到 section；page 可选（PDF 有，文本无）。
- 稳定 section path：`chapter_title / section_title / ordinal`。

### 4.3 Chunk

- 目标 500-800 token，约 15% overlap；中文按字符近似（约 1 token ≈ 1.5 汉字）估算，按段落边界切。
- canonicalize：NFC、CRLF→LF、去行尾空白、折叠 3+ 空行。
- chunk ID：`hash(material_id + chapter/section path + canonical text + chunker_version + normalization_version)`；未变文本 ID 不变。
- 每个 chunk 存：id、section_id、material_id、chapter、section、page、text、token_count、content_hash、ordinal。
- 不在 chunk 里塞 answer_key/rubric；这些属于 quiz_questions。

### 4.4 检索

**本迭代推荐：词法检索（无额外服务）**

- 查询词：复用现有 `terms()`（中文 bigram + 英文词），过滤停用词。
- 评分：BM25/TF-IDF + section title 命中加分 + 当前节点词命中加分。
- 范围：先当前 `node_id` 相关 chunks（按 node 关键词/section 匹配），再全材料回退；返回 `top_k=6`。
- 覆盖率：
  - `full`：top chunk 分数超过阈值，且覆盖查询主词；
  - `partial`：有命中但主词覆盖不全；
  - `zero`：无 chunk 过阈值。
- 输出保持现有 agent 契约：
  ```json
  {
    "chunk_id": "...",
    "material_id": "...",
    "material_title": "...",
    "chapter": "...",
    "section": "...",
    "page": 18,
    "text": "...",
    "score": 12.3,
    "coverage": "full|partial|zero"
  }
  ```
- **禁止**：fixtures 兜底、`search_web` 兜底、把通用知识伪装成材料。
- 追问继承：如果当前问题很短（“为什么？”“举个例子”），带上上一轮的 chunk 作为查询上下文；这是 `search_materials` 的内部策略，不改变工具签名。

### 4.5 Embedding（bge-m3 已就绪）

本机已确认：Ollama `0.40.21`，`bge-m3:latest` 已拉取（1.2GB）。因此本迭代直接用 **bge-m3 + 词法 hybrid**，不再分 Phase A/B。

- 入库时按 chunk 调用 Ollama Embedding API（优先 `POST /api/embed`，兼容 `/api/embeddings`），模型 `bge-m3`，维度 1024。
- 存 `chunk_embeddings(chunk_id, model, dim, vector, updated_at)`；`vector` 用 Float32 BLOB，不引入外部向量库。
- 查询时：
  - 用 `bge-m3` embed 查询文本；
  - 对候选 chunks 做精确 cosine（40 章约 1-2k chunk，JS 足够）；
  - 与词法 BM25 做 RRF/加权融合（建议向量 0.65 + 词法 0.35，节点/节标题命中加分）；
  - top_k=6；返回 `score`、`coverage`。
- Ollama 不可用：**退回词法检索**，在 trace/状态里标 `EMBEDDING_UNAVAILABLE`；不阻塞聊天，不调用外部服务。
- 入库时 Ollama 不可用：chunks 仍落库，`materials.embedding_status='pending'`；词法可查；提供重试接口补 embedding；材料不因 embedding 失败而丢弃。
- 模型/维度变化：记录 model/dim；旧向量不匹配时重嵌入；检索阈值重新校准。
- 禁止：把外部云向量服务作为默认；不引入 sqlite-vec/LanceDB（当前规模不需要）。

> 如果 Ollama 或 bge-m3 在实现时不可用，按上面的词法 fallback 交付，并在验收报告里明确标记降级；不伪造向量结果。

## 5. 出题

### 5.1 五种题型

> 用户明确列了 4 种，但要求 5 道题“每题题型都不一样”。必须有第 5 种；推荐“验证指标”。备选：场景诊断 / 方案设计。

| type | 名称 | 考什么 | 好例子（RAG） | 禁止 |
|---|---|---|---|---|
| `concept` | 概念理解 | 用自己的话解释/区分，不是背定义 | “用你自己的话解释：为什么 RAG 不把所有材料直接塞进上下文？只能留一个理由，你选哪个？” | 复述原文定义、名词解释 |
| `business` | 业务运用 | 在业务/客户场景里怎么用、先做什么 | “客户抱怨 AI 助手答非所问。你会先判断是检索没找到，还是生成没用好？给出排查顺序和依据。” | 写代码、调 API、改参数 |
| `tradeoff` | 取舍权衡 | 两个方案怎么选，收益/代价/何时不该用 | “只有两周，先做更好的 chunk 切分，还是先做引用展示？说明选择、收益和代价。” | 只问“哪个好”不要求理由 |
| `cost_risk` | 成本风险 | 成本驱动、失败模式、业务风险、缓解 | “这个 RAG 功能上线后，哪些成本会随用量增长？最坏情况下会出什么业务风险？” | 只问 token 单价、只问代码异常 |
| `metrics` | 验证指标 | 怎么定义成功、上线前怎么验收、上线后看什么 | “你怎么定义这个学习助手 RAG 功能的成功？上线前用什么验收，上线后看什么指标？” | 只问“准确率是多少”这种单点数字 |

**业务/产品视角规则**（生成 prompt 与评分 rubric 共用）：

- 问客户问题、产品决策、业务结果、团队取舍、成本/风险、验收指标。
- 不出现：函数、类、SQL、表结构、API 参数名、SDK、部署命令、代码片段。
- 术语必须能用业务语言解释；如果题目必须出现技术词，题目要同时给出业务语境。
- 题目不能是“把原文一句话挖空”；必须要求解释、应用、比较、判断或设计。
- 答案不能靠背诵；answer_key 是“关键点”，不是逐字范文。

### 5.2 生成输入 / 输出

**输入**：

- `session_id`、`node_id`、当前节点 title/summary；
- 当前会话检索到的 source chunks（含 chunk_id/material/chapter/section/page/text）；
- learner profile（产品/方案视角、薄弱点、偏好）；
- 固定 5 种题型清单与禁用词表。

**一次调用生成 5 道题**（省 token；便于一次性校验类型组合）。如果单题不合格，只修复该题（最多 1 次）。

输出 JSON：

```json
{
  "questions": [
    {
      "type": "concept|business|tradeoff|cost_risk|metrics",
      "question": "面向学习者的题面",
      "business_context": "这道题的业务场景/角色",
      "source_chunk_ids": ["chunk_x"],
      "source_label": {
        "material_id": "mat_x",
        "material_title": "RAG 与知识库",
        "chapter": "第 2 章 RAG 基础",
        "section": "2.2 检索增强生成",
        "page": 18
      },
      "answer_key": ["关键点 1", "关键点 2", "关键点 3"],
      "rubric": {
        "anchors": ["0 空白/跑题", "1 ...", "2 ...", "3 ...", "4 ...", "5 ..."],
        "must_mention": ["关键点 1", "关键点 2"]
      },
      "cognitive_level": "understand|apply|analyze|evaluate",
      "understanding_rationale": "为什么这题不能靠抄原文回答"
    }
  ]
}
```

**公开 / 内部**：

- `QuestionPublic`：`id/index/type/question/business_context/source_label/difficulty`。
- `QuestionInternal`：`answer_key/rubric/source_chunk_ids/understanding_rationale`；答题前不下发。
- 来源标签可以在答题前显示；来源引文（chunk 原文）答题后再显示，避免泄题。

### 5.3 生成校验（必须通过才开考）

- JSON schema 合法；恰好 5 题；5 种 type 各 1 道。
- 每题至少 1 个 `source_chunk_id`，且该 ID 在本次提供的 chunks 中。
- 题面不能与任一 source chunk 有 ≥20 个连续汉字的直接复制；不能是“什么是 X”式的纯定义题。
- 禁用词表命中 → 拒绝：`函数`、`类`、`SQL`、`API`、`表结构`、`参数`、`SDK`、`部署`、`代码` 等（允许作为业务语境的“系统/工具”等词）。
- `answer_key` 非空；rubric 有 0-5 锚点；题面不得包含 answer_key 的关键点原文。
- 每题必须有 `business_context` 与 `understanding_rationale`。
- 修复 1 次仍失败 → `quiz_session.status=failed`，向用户明确报错；**不伪造题目、不退回 fixtures**。

### 5.4 会话与题目存储

```text
quiz_sessions(
  id, unit_id, node_id, material_id, status, question_count,
  current_index, model, created_at, updated_at
)
quiz_questions(
  id, session_id, ordinal, type, public_json, internal_json,
  source_chunk_ids_json, status, created_at
)
quiz_attempts(
  id, question_id, user_answer, score, band,
  missing_points_json, feedback, model, latency_ms, created_at
)
```

- 状态：`generating → ready → active → completed | failed | stale`。
- 5 题一次性生成；`current_index` 逐题推进；跳过/重复走 command。
- 题目缓存：同一 material/node/revision 的题目可复用；材料重建或 chunk 版本变化 → stale，不复用。
- 每题存 citation 快照（material/chapter/section/page/quote），即使材料后续更新也能追溯。

### 5.5 溯源 UI

- 题面下方：`来源：RAG 与知识库 · 第 2 章 · 2.2 检索增强生成（p.18）`。
- 答题前不显示 chunk 原文/answer_key；只显示标签。
- 答题后：显示本题引文（chunk 原文片段）+ 评分反馈。
- 验收硬要求：10/10 题有有效 source_label 和 source_chunk_id；至少 8/10 题的来源能支撑 answer_key。

## 6. 评分

### 6.1 合同（沿用 current-v3 的评分不变量）

- **独立评分**：DeepSeek Flash；MUST NOT 回退 MiMo；主 LLM 不参与打分。
- 输入：题面 + 用户回答 + source chunks + answer_key + 0-5 anchors。
- 输出：
  ```json
  {
    "score": 0,
    "band": "full|half|off_topic|skipped",
    "missing_points": ["..."],
    "feedback": "给学习者看的中文反馈",
    "confidence": 0.0
  }
  ```
- 8s 总预算，无自动重试；失败 → `SCORE_UNAVAILABLE`，不写 attempt，允许重答。
- 已评分 attempt 不可变；重复提交 409。
- `skipped`：空白/明确跳过/超时未答 → 代码直接判 `band=skipped, score=0`，不调用模型；仍写 attempt。
- `off_topic`：与题目/来源无关 → 0-1 分；`half`：部分关键点 → 2-3；`full`：覆盖关键点且推理合理 → 4-5。
- 评分提示词只允许使用题目、answer_key、rubric、source chunks；不允许引入外部知识。

### 6.2 评分提示词结构（草案）

```text
System: 你是独立评分员，只按给定 answer_key 和 anchors 评，不参与出题，不补充材料外知识。
User:
  题面: ...
  用户回答: ...
  来源 chunks: [chunk text...]
  answer_key: [...]
  anchors: 0-5 ...
  输出 JSON: {score, band, missing_points, feedback, confidence}
```

- 评分员要识别“背术语但没理解”“答非所问”“只答一半”“跳过”。
- feedback 用业务语言，先结论后缺什么，最后一句下一步建议。
- 不因字数多给分；不因术语多给分；不因和主 LLM 风格一致给分。

### 6.3 10 个标准答案的校准集

固定 10 个 case，覆盖：

| 类型 | 数量 | 说明 |
|---|---:|---|
| 全对 | 3 | 覆盖 answer_key 的主要关键点，表述可不同 |
| 对一半 | 3 | 只覆盖部分关键点，或有明显遗漏 |
| 跑题 | 2 | 答了别的概念/只讲代码实现/与题目无关 |
| 跳过 | 2 | 空白/“跳过”/超时 |

每个 case 存：`question_id`、题面、source chunks、answer_key、rubric anchors、用户回答、**裁判标签**（band + 简短理由）。裁判由用户选择的**另一个大模型**生成（模型待定，见 DQ-011），不是 DeepSeek 评分模型，也不是 MiMo 出题模型。

**一致的定义（已确认）**：

- 主指标：`band` 完全一致（full/half/off_topic/skipped）。
- 次指标：分数在 ±1 内一致（对齐 current-v3 的 exact/within-1 目标）。
- 本次验收：总体 band 一致 ≥6/10；如果 <6，停止，和用户讨论后改标准/评分提示词，再重跑。
- **跳过不是模型能力**：2 个 skipped case 由代码规则判定，不调用评分模型。同时报告：
  - 总体 band 一致 ≥6/10；
  - 模型实际评的 8 题（3 全对 + 3 半对 + 2 跑题）≥6/8；
  - 跳过处理 2/2。
- 长期目标：current-v3 的 80%（8/10）一致率；6/10 只是本次最低门槛。

> 与 current-v3 的冲突：设计文档写 10-20 个标注答案、exact/within-1 ≥80%；用户本次要求 10 个、至少 6 个一致。本设计把 6/10 作为**本次验收下限**，80% 作为**长期目标**；用户已确认。

### 6.4 裁判流程（独立大模型 + 人工抽检）

1. 固定 10 个 case；裁判模型先标 band + 理由（不看 DeepSeek 评分输出）。
2. 跑 DeepSeek 评分；导出 `{case_id, judge_band, model_band, model_score, missing_points}`。
3. 统计 band 一致数、±1 一致数；低于 6 就停下来讨论。
4. **人工抽检**：用户至少复核 judge/scorer 不一致的 case（建议 10 个都看），确认裁判标签是否合理。裁判也是模型，存在共同偏差；不做人工抽检时，验收报告必须标注“模型对模型”，不能写成“人工一致”。
5. 讨论后只能改：rubric/answer_key/评分提示词/裁判提示词/裁判模型；每次改动记录版本并重跑。
6. 不把“改到测试集上通过”当成质量提升；保留失败样例。

### 6.5 Provider 前置

- 用户已确认提供 DeepSeek API；当前 `.env` 只有 `DEEPSEEK_MODEL=deepseek-flash`，`DEEPSEEK_API_KEY` 仍为空。需要写入真实 key，不要把 key 发到聊天里。
- 设计上：没有 key → `SCORE_UNAVAILABLE`；不出分、不写 attempt；允许重答。
- 评分 MUST NOT 回退 MiMo；裁判模型也 MUST 独立于 DeepSeek/MiMo。
- 裁判模型：**本地 Ollama `qwen2.5:7b`**（用户选择；拉取中）。7b 未就绪时可用 `qwen2.5:3b` 做 smoke，但正式验收必须用 7b；两者都是独立模型。

## 7. Agent 集成（本迭代不改 harness）

- `runTurn` 继续程序化判断：模式/状态机决定调用 `search_materials`、`generate_quiz`、`score_answer`、`update_plan`、`remember`。
- 模型只负责“生成题面/评分/讲解文本”，不负责选工具。
- `TurnResult` 保持向后兼容；新增可选字段：`quiz_session_id`、`question_public`、`score`、`band`、`missing_points`、`source_label`。
- 语音层只消费 `TurnResult`；不 import agent 内部状态。
- 不新增通用工具循环；`budget.max_steps=3` 仍是报告值，不是自由循环。

## 8. 未来 agent harness（怎么做，不在本迭代）

当前问题：工具调用是写死的分支；加能力要改主链路，trace/eval 不够。未来迁移步骤：

1. **工具清单**：每个工具定义 JSON schema、副作用、超时、成本、是否需要确认；`search_materials`、`generate_quiz`、`score_answer`、`update_plan`、`remember` 都登记。
2. **工具执行层**：统一校验参数、超时、重试、trace、错误码；模型不能写 SQL/代码，只能调注册工具。
3. **有界 harness**：`plan → act → observe → reflect`；硬预算（步数/token/时间/成本）；每步写 trace；失败可恢复。
4. **技能化**：quiz/teach/review 先做成确定性 skill；harness 只在 skill 之间选择，不让模型自由发挥。
5. **评测/护栏**：工具选择准确率、任务成功率、越权/幻觉/成本/延迟；kill switch；灰度。
6. **迁移**：一次迁一个 skill，保留当前固定分支作为 fallback；没有 eval 不上自由循环。

## 9. 外部补充链路（延期，已记录）

- 本迭代：不联网、不抓网页、不调用 `search_web`；材料没讲就明确说“材料里没讲”。
- 记录：`docs/adr/0001-defer-external-supplement.md`。
- 后续实现时必须补：provider 选择、来源/时间戳、引用、rate limit、安全（prompt injection/网页内容不可信）、source tier、评测、用户显式触发。
- 当前 `mock-llm` 的 `search_web` fixture 兜底要在实现时移除；否则会违反“无外部补充”规则。

## 10. 验收

### 10.1 出题质量（用户规则）

- 抽 10 道题（建议 2 个会话 × 5 题；固定样本并记录）。
- 独立裁判盲评（默认用同一个裁判大模型，用户抽检；不看生成器标签）：
  - **题型正确**：题目实际类型 == 生成类型；≥8/10。
  - **必须理解**：不能靠抄原文/背定义回答，必须解释、应用、比较、判断或设计；≥8/10。
- 失败处理：<8 先和用户讨论，不改题库/提示词就重跑不算；记录失败样例。

### 10.2 评分一致性（用户规则）

- 10 个标准答案：3 全对、3 半对、2 跑题、2 跳过。
- 独立裁判模型先标 band；DeepSeek 评分；band 一致 ≥6/10；模型实际评的 8 题 ≥6/8；跳过 2/2。
- 若 <6：停止，和用户讨论后改标准/提示词/答案键，再重跑；不静默调参。
- 用户至少抽检 judge/scorer 不一致的 case；不做人工抽检时，报告标注“模型对模型”。
- 通过后，长期目标对齐 current-v3 的 80%。

### 10.3 检索（沿用 KB spec）

- 5 material-in / 5 material-out / 5 partial + hard negatives。
- 节级引用正确率；coverage 判断正确；无 fixtures/web 兜底。
- 10/10 题有 source_label + source_chunk_id。

### 10.4 端到端

- 一次会话 5 题、1 题 1 题；每题有来源；答完有分数/缺什么/反馈；答错补讲 + 计划提议。
- 出题/评分/检索均有 trace；无外部补充。
- 现有 `agent-smoke`、`agent-mode-smoke` 不回归。
- 成本/延迟：出题一次调用 ≤ 30s；评分 ≤ 8s；单会话 token/成本记录。

## 11. 数据/API（草案）

新增表：`chapters`、`sections`、`chunks`、`chunk_embeddings`、`quiz_sessions`、`quiz_questions`、`quiz_attempts`、`ingest_runs`（可选）。

API（内部/HTTP 均可，工具契约不变）：

- `POST /api/materials`：上传 + 解析 + chunk；返回 per-file status。
- `GET /api/materials/:id/tree`：材料 → 章 → 节。
- `POST /api/units/:id/quiz-sessions`：生成 5 题；返回 `QuestionPublic[]`。
- `GET /api/quiz-sessions/:id`：当前题/进度。
- `POST /api/quiz-sessions/:id/answers`：提交答案 → 评分。
- `POST /api/quiz-sessions/:id/skip`：跳过 → band=skipped。
- `POST /api/quiz-sessions/:id/retry`：材料/session stale 时重建（可选）。

## 12. 风险

- **PDF 解析**：`pdfjs-dist` 是新增依赖；已验证 Windows/Node 24，但要在 CI/其他机器复验。
- **出题质量**：LLM 可能生成“背定义/代码题”；必须有校验 + 裁判/人工抽检；不能只看 schema 通过。
- **评分前置**：DeepSeek key 待写入 `.env`；没有 key 就没有验收。
- **embedding 依赖**：Ollama/bge-m3 已在本机可用；Ollama 停机时退回词法，报告降级。
- **裁判模型待定**：DQ-011 未选具体模型；模型对模型有共同偏差，必须人工抽检不一致 case。
- **泄题**：来源标签/引文不能提前给答案；公开/内部字段必须分离。
- **评测偏差**：裁判标签是标准；不能边看模型输出边改标签；改动要留版本。

## 13. 实现顺序（批准后）

1. KB schema + 解析（RAG v3: pdfjs-dist）+ 章节/chunk + bge-m3 embedding + hybrid 检索；`search_materials` 切真实数据；移除 fixtures/web 兜底。
2. 出题 session + 5 类型 prompt + validator + 存储 + 逐题 UI（来源标签）。
3. DeepSeek 评分 adapter + 8s/无回退/SCORE_UNAVAILABLE + quiz_attempts。
4. 10 题质量抽检 + 10 答案评分一致性；不达标先讨论。
5. 通过后：外部补充（ADR 后续）；裁判模型/embedding 升级视评测结果。
6. 最后再讨论 agent harness 迁移；本迭代不动。

## 14. 已确认 / 剩余待定

已确认（2026-12-10）：

1. 第五种题型 = **验证指标**。
2. 5 题按 **20 分钟学习会话**生成；会话开始一次性生成并校验。
3. 答题前只显示来源标签，答题后显示引文。
4. 检索用 **bge-m3 + 词法 hybrid**；Ollama/bge-m3 已在本机可用。
5. 评分用 **DeepSeek Flash**；用户提供 key/model；不回退 MiMo。
6. 评分门槛：总体 band ≥6/10；模型实际评的 8 题 ≥6/8；跳过 2/2；长期 80%。
7. 10 个标准答案由**本地 Ollama `qwen2.5:7b`**裁判（独立于 DeepSeek/MiMo）；需要人工抽检不一致 case。

**剩余前置**：

- 把 `DEEPSEEK_API_KEY` 写入 `.env`（当前为空；`DEEPSEEK_MODEL=deepseek-flash` 已设置）。
- 等 `qwen2.5:7b` 拉取完成；未完成时可用 `qwen2.5:3b` 做 smoke，正式验收用 7b。
- 确认这版设计后，落成 OpenSpec change + tasks，再开始接 KB/出题/评分。
