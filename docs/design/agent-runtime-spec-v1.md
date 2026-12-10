# Agent Runtime Specification v1（Implemented）

Status: **CURRENT — describes the implemented walking skeleton** (updated 2026-12-10, RAG v3 merged)
Scope: 文本回合的 Agent 运行时、工具、存储、API、trace、真实知识库检索。
Related:
- `docs/design/agent-infrastructure-v1.md` — 目标架构 DRAFT（包含尚未实现的工具循环、语音层）
- `docs/design/grounded-quiz-v1.md` — 真实知识库 + 5 题出题/评分（已实现并通过验收）
- `docs/design/knowledge-retrieval-v3.md` — RAG v3 检索、RRF、rerank、coverage、引用
- `docs/design/knowledge-ingestion-v3.md` — RAG v3 入库、父子索引、版本、软删除
- `docs/design/current-v3.md` — 语音/学习 UI 合同

> 本文档只描述当前代码的真实行为。标为 **Mock** 或 **Not implemented** 的内容不是承诺；目标设计以 `agent-infrastructure-v1.md` 为准。

## 0. Runtime 一句话

一个**按模式分支的薄回合运行时**：加载会话上下文 → 关键词路由 → 执行该模式的固定工具链 → 生成回答 → 写消息/tool calls/events/trace → 返回 `TurnResult`。

它目前**不是**通用 agent 循环：没有自由规划、没有通用多步工具循环、没有 ASR；文本回合支持 **SSE 流式文本 + Breezeblue 流式 PCM TTS**。知识检索已经是 **RAG v3**（SQLite + FTS5 + bge-m3 dense + 本地 BGE reranker + coverage/引用），不再读 fixtures。

## 1. 当前不变量（代码强制）

以下行为由当前实现保证：

- **INV-R1**：每个回合 MUST 先创建 `turns` 行，并写入 user message；结束时写入 assistant message 和 `turn_done` 事件。
- **INV-R2**：每回合的 route 结果 MUST 写入 `turns.intent`；`learning_units.teaching_mode` 是**会话模式**（`explain/quiz/interview/review`），只能由 `PATCH /api/units/:id/mode` 修改，回合路由不得覆盖。
- **INV-R3**：每个工具调用 MUST 写 `tool_calls`，成功/失败都记录；工具异常转换为 `status=error`，不向 HTTP 层抛出。
- **INV-R4**：`explain/chat` 在 `LLM_MODE=mimo` 且 key 存在时 MUST 尝试 MiMo；失败 MUST 回退 mock，并在 `warnings` 里写 `MIMO_FALLBACK`。
- **INV-R5**：`explain` 且材料命中时 MUST 调用 `remember`，写 unit + conversation 级记忆。
- **INV-R6**：HTTP 响应 MUST 返回 `TurnResult`，包含 `phase/mode/preface/answer/speech/affect/citations/llm/agent/active_question/pending_plan_change/trace/memory/plan/budget`。
- **INV-R7**：服务 MUST 只绑定 `127.0.0.1`；当前版本没有鉴权。
- **INV-R8**：工具结果必须是可 JSON 序列化的对象；`tool_calls.result_ref` 当前直接存结果 JSON。

## 2. 组件图

| 组件 | 文件 | 职责 |
|---|---|---|
| HTTP API | `server/index.mjs` | Fastify 路由、上传、会话/单元/回合入口 |
| Runtime | `server/agent.mjs` | `runTurn`：加载上下文、路由、工具、compose、trace、持久化 |
| Router / Templates | `server/mock-llm.mjs` | 关键词路由、preface、affect、mock compose |
| Tools | `server/tools.mjs` | 检索/记忆/计划/测验的实现；检索走 RAG v3 |
| LLM Adapter | `server/providers/mimo.mjs` | MiMo chat/completions；explain/chat 的真实生成 |
| TTS Route | `server/index.mjs` | `POST /api/tts`（MP3 兼容）+ `POST /api/tts/stream`（PCM 流） |
| Voice Playback | `client/src/avatar/AliceViewer.tsx` | 按句 PCM 调度、振幅口型、status、呼吸动画 |
| Storage | `server/db.mjs` + `server/kb/schema.mjs` | Agent/quiz 表 + RAG v3 schema、CRUD |
| Knowledge Base | `server/kb/*` | 抽取、结构、切块、embedding、FTS、RRF、rerank、coverage、引用 |
| Quiz | `server/quiz.mjs` | 5 题生成、校验、DeepSeek 评分、attempt 持久化 |
| Fixtures | `server/fixtures.mjs` | 旧 fixtures；真实检索不再使用（仅历史工具/测试） |
| UI | `client/src/agent/AgentSidebar.tsx` | 数字人一侧的对话 dock（transcript/输入/模式状态）+ 侧栏模式选择、计划编辑/确认、记忆、trace、引用 |
| Main Avatar | `client/src/avatar/AliceViewer.tsx` | 真实 Alice VRM；不参与 agent 决策 |

## 3. 回合生命周期（Implemented）

```mermaid
flowchart TD
    A["POST /api/units/:id/turns<br/>{ text }"] --> B["runTurn(db, unitId, text)"]
    B --> C["getUnitContext<br/>conversation · unit · profile · memory · plan"]
    C --> D["createTurn + user message + turn_start"]
    D --> E["route(userText)<br/>keyword regex"]
    E --> F["UPDATE turns.intent<br/>teaching_mode only for learning phases"]
    F --> G["preface + preface event"]
    G --> H{"phase"}
    H -->|explain| I["search_materials<br/>RAG v3: dense + FTS + RRF + rerank"]
    H -->|check| J["search_materials top_k=4"]
    H -->|quiz| K["start_quiz"]
    H -->|review| L["recall memory"]
    H -->|plan| M["get_plan"]
    H -->|chat / command| N["no tool"]
    I --> O["composeAnswer"]
    J --> O
    K --> O
    L --> O
    M --> O
    N --> O
    O --> P{"LLM_MODE + phase"}
    P -->|"mimo + explain/chat"| Q["mimoCompose"]
    P -->|else| R["composeMock"]
    Q --> S["assistant message<br/>llm_compose + compose events"]
    R --> S
    S --> T{"explain and material hit?"}
    T -->|yes| U["remember<br/>unit + conversation memory"]
    T -->|no| V["skip"]
    U --> W["turn_done + finishTurn"]
    V --> W
    W --> X["return TurnResult"]
```

## 4. 会话模式与回合路由（Implemented）

**会话模式**来自 `learning_units.teaching_mode`，默认 `explain`，由 UI/API 显式切换：

| 会话模式 | UI | 行为 |
|---|---|---|
| `explain` | 教学 | 保留关键词路由；用户提问/聊天/检查/计划/命令 |
| `quiz` | 测验 | 有 active question 时评分；没有时出下一题；答对继续，答错重讲并提议改计划 |
| `interview` | 模拟面试 | 同上，题目来自 `INTERVIEW_FIXTURES`，反馈按面试口径 |
| `review` | 复习 | 先召回薄弱点，再出复习题；评分与补讲同 quiz |

规则：

- 有 `active_question` 且输入不是 `command`/`plan` 时，输入视为答案，按 active question 的 mode 评分。
- 会话模式为 `quiz/interview/review` 且没有 active question 时，除 `command`/`plan` 外的输入启动一道题。
- `explain` 模式下的 `review` 关键词仍然是“回忆上次卡点”，不会启动复习题；只有会话模式 `review` 才进入复习循环。
- 切换模式会清空 `active_question`，避免跨模式残留。

**回合路由**仍是关键词正则，不是 LLM 决策；顺序敏感。

| phase | 触发（当前正则） | 工具 | compose | 说明 |
|---|---|---|---|---|
| `command` | `跳过｜换一题｜下一题｜重复｜再说一遍｜停止｜别说了` | 无 | mock | `skip/repeat/stop`；quiz/interview/review 模式下 skip 会清空当前题并直接出下一题 |
| `quiz` | `考考我｜测验｜出题｜做题` 或会话模式 `quiz` | `start_quiz` / `score_answer` | mock | 有题评分；无题出题；答对出下一题，答错补讲 + 计划提议 |
| `interview` | 会话模式 `interview` | `start_interview` / `score_answer` | mock | 面试题、评分、追问 |
| `review` | `上次｜卡住｜记得｜忘｜复习` 或会话模式 `review` | `recall` / `start_quiz` / `score_answer` | mock | explain 模式下只召回摘要；review 模式进入复习循环 |
| `plan` | `计划｜今天｜本周｜安排` | `get_plan` | mock | 读 `study_plan_items`；修改走 UI/确认流 |
| `check` | `检查｜我说一遍｜复述` | `search_materials(top_k=4)` | mock | 提示用户自己复述；不替用户作答 |
| `explain` | `什么是｜为什么｜怎么｜解释｜区别｜原理` 等知识类问句 | `search_materials`（RAG v3，node scope 优先，缺失时全库） | MiMo、Ollama chat 或 mock | 材料优先；coverage=full/partial 用引用，zero 明确说材料没讲；**不联网** |
| `chat` | 兜底；问号且长度足够时也触发检索 | 无；`needsKnowledge` 时同 `explain` | MiMo、Ollama chat 或 mock | 材料命中时用抽取式材料回答 |

**RAG v3 检索**：`search_materials` 返回 `{coverage, hits, sections, citations, warnings, meta}`；`coverage` 由校准阈值 + reranker 分数决定（full/partial/zero）。追问会继承上一轮问题（`buildRetrievalQuery`）。`zero` 时不返回 hits/citations，Agent 明确说“材料里没讲”。

**Mock 评分**：`score_answer` 用题目的 `keywords` 做关键词命中，命中率 ≥ 0.6 算通过；分数、命中/遗漏关键词、expected 都写进结果和 trace。答错时额外调用 `search_materials` 补讲、`update_plan` 写 pending 计划变更、`remember` 写薄弱点。

**Mock 行为**：`start_quiz`/`start_interview` 仍是 fixture 数组（旧路径）；真实测验走 `server/quiz.mjs`。`search_web` 仍保留 fixture 实现，但 Agent 不再调用它（ADR-0001 延期外部补充）。

## 5. 工具契约（Implemented / Mock）

| 工具 | 输入 | 输出 | 数据源 | 状态 |
|---|---|---|---|---|
| `search_materials` | `query`、`node_id?`、`top_k` | RAG v3 `{coverage, hits, sections, citations, warnings, meta}`；hit 含 `chunk_id/section_id/material_id/material_title/chapter/section/heading_path/text/score` | SQLite RAG v3（chunks + FTS5 + bge-m3 + reranker） | **已实现**：真实知识库；不再读 fixtures |
| `search_web` | `query`、`lang` | 2 条 fixture 结果 | `server/fixtures.mjs` | **未接入**：ADR-0001 延期；Agent 不调用 |
| `recall` | `scope` | `{summary, weak_points, scopes}` | SQLite `memory_summaries` | 已实现 |
| `remember` | `note`、`scope`、`weak_points` | `{memory_id, scope, summary}` | SQLite `memory_summaries` | 已实现；写 unit + conversation |
| `get_plan` | `range` | `study_plan_items[]` | SQLite | 已实现；当前只读 `today` |
| `update_plan` | `change` | `{status:'pending_confirmation', request_id}` | SQLite `plan_change_requests` | 已实现；quiz 答错时 runtime 会调用 |
| `start_quiz` | `node_id`、`index?` | `{question, expected, keywords, index, total}` | `QUIZ_FIXTURES` | **Mock** 题库；评分由 `score_answer` 做 |
| `start_interview` | `node_id`、`index?` | `{question, expected, keywords, index, total}` | `INTERVIEW_FIXTURES` | **Mock** 面试题 |
| `score_answer` | `expected`、`keywords`、`answer` | `{score, passed, matched, missed, expected}` | 关键词命中 | 启发式，无 LLM 调用 |
| `fetch_url` | — | — | — | **Not implemented** |

工具失败：`callTool` 捕获异常，写 `tool_calls(status=error, error_code=TOOL_ERROR)`，返回 `null`；没有自动重试。

## 6. LLM Provider（Implemented）

### 6.1 Mock

`server/mock-llm.mjs` 提供：

- `route(userText)`：关键词路由。
- `preface(phase)`：固定安抚/说明文案。
- `affectFor(phase)`：`thinking/curious/concerned/happy/neutral`。
- `compose(...)`：按 phase 模板生成回答；材料命中时带 citations；否则走联网/通用/"没讲"。

### 6.2 MiMo

`server/providers/mimo.mjs`：

- 仅当 `LLM_MODE=mimo` 且 `MIMO_API_KEY` 存在时启用。
- 仅用于 **`explain` / `chat`**；其他 phase 仍走 mock。
- `POST ${MIMO_BASE_URL}/chat/completions`，Bearer auth，`mimo-v2.6-flash`（由 `MIMO_CHAT_MODEL_FAST` 决定）。
- `max_completion_tokens=400`、`temperature=0.5`、`thinking: {type:'disabled'}`、30s timeout。
- prompt 由 system + 最近 6 轮 `user_text/assistant_text` + 当前 user 组成；`history` 来自 `getUnitContext().recentTurns`。
- 失败：回退 `composeMock`，`warnings: ["MIMO_FALLBACK"]`，`llm.mode='mock'`，`llm.reason` 记录错误。
- 成功：`llm = {mode:'mimo', model, usage, latency_ms}`。

### 6.3 环境变量

```text
LLM_MODE=mock|mimo
MIMO_BASE_URL=https://api.xiaomimimo.com/v1
MIMO_CHAT_MODEL_FAST=mimo-v2.6-flash
MIMO_CHAT_MODEL_STRONG=mimo-v2.6-pro
MIMO_API_KEY=***
```

`MIMO_CHAT_MODEL_STRONG` 当前未被 runtime 使用；只有 FAST 被调用。

### 6.3 Breezeblue TTS（已实现，流式 PCM）

主路径 `POST /api/tts/stream`：

- BFF 用 `xi-api-key` 调 `POST https://api.breeze.blue/v1/text-to-speech/{voice_id}/stream?output_format=pcm`；
- 请求体：`{ text, language_code: "zh" }`；流式端点文本上限 1000 字符；
- 返回 `audio/pcm`（24kHz mono，16-bit little-endian）；
- 客户端按 Int16LE 转 Float32，按句缓冲 PCM；每句一个 TTS stream，首块约 1-1.4s；
- 前端先朗读 `preface`（如“我先从你的材料里找一下…”），同时预取第一句回答，掩盖首句合成延迟；
- Breezeblue 当前套餐限制 1 个并发生成：客户端同一时刻只发 1 个 TTS 请求，当前句流结束后立刻预取下一句，用当前句的播放时间覆盖下一句的合成延迟；
- 播放使用共享的 AudioContext 游标连续调度，句子之间只留约 20ms 间隔；首块先攒约 200ms 再开播，降低网络抖动造成的断音；
- 文本按句/子句切分，每句独立 TTS stream；首句先合成、后续句继续；
- 播放时用 `AnalyserNode` RMS 驱动 VRM 的 `aa` 口型；TTS 请求失败才回退 `speechSynthesis`；
- 客户端只把 `speech`（当前句/子句）送 TTS，不念 citations；
- 主画面不再逐句替换字幕：完整回复保留在数字人一侧的对话 dock 中，TTS 只负责声音与口型。

兼容路径 `POST /api/tts`：非流式 MP3，保留给简单场景/调试。

状态：`爱丽丝正在准备声音…`（首块到达前）→ `爱丽丝正在说…`（开始播放）→ 队列清空后 `爱丽丝在这儿`。

## 7. 持久化模型（Implemented）

所有表在 `server/db.mjs`；使用 Node 内置 `node:sqlite`。

| 表 | 关键字段 | 关系/说明 |
|---|---|---|
| `learner_profile` | id=1、preferences_json、weak_points_json、history_summary | 单用户档案 |
| `conversations` | id、title、current_topic、status | 1:N learning_units |
| `learning_units` | id、conversation_id、node_id、teaching_mode、target_minutes、status、score_summary_json、active_question_json | 20 分钟目标；`teaching_mode` 是会话模式，只由 mode API 更新；`active_question_json` 保存当前待答题 |
| `turns` | id、unit_id、mode、intent、status、trace_ref | 一次输入输出；`intent` 存本回合 phase |
| `messages` | id、turn_id、role、text、speech_text、citations_json | user/assistant 两条；citations 随消息持久化并在刷新后恢复 |
| `tool_calls` | id、turn_id、step_no、tool、args_json、result_ref、status、latency_ms、tokens_in/out、cost_usd、error_code | result_ref 当前直接存结果 JSON |
| `turn_events` | id、turn_id、type、payload_json | turn_start/route/preface/tool_call/llm_compose/compose/turn_done |
| `memory_summaries` | scope(profile/conversation/unit)、scope_id、summary、weak_points_json | `remember` 写 unit+conversation |
| `study_plan_items` | week_start、date、node_id、activity、target_minutes、status、source、confirmed | 计划项 |
| `plan_change_requests` | unit_id、change_json、status | `update_plan` 写入 pending；confirm 后 applied 到 `study_plan_items`，reject 后保留审计 |
| `materials` | RAG v3：id、kind、collection_id、title、filename、format、status、role、trust_tier、content_hash、deleted_at 等 | 真实知识库材料；`role=artifact` 不参与检索；`deleted_at` 为软删除 |
| `collections` / `artifacts` / `snapshots` / `document_versions` / `sections` / `chunks` / `chunk_embeddings` / `chunk_fts` / `calibrations` | RAG v3 父子索引、版本、FTS、向量、校准 | 由 `server/kb/schema.mjs` 创建；`openDb()` 执行 `migrateKb` 升级 |
| `quiz_sessions` / `quiz_questions` / `quiz_attempts` | 5 题会话、公开/内部题目、DeepSeek 评分 attempt | 由 `server/db.mjs` 创建；source_chunk_ids 指向 RAG chunk |

迁移：Agent/quiz 表用 `CREATE TABLE IF NOT EXISTS`；`turns.intent`、`learning_units.active_question_json` 通过 `PRAGMA table_info` 检查后 `ALTER TABLE ADD COLUMN`；RAG v3 由 `migrateKb()` 升级到 schema v3（`materials.role/deleted_at`、collection、父子索引、FTS、校准）。

## 8. Public API（Implemented）

| Method | Path | 输入 | 输出/说明 |
|---|---|---|---|
| GET | `/api/conversations` | — | 会话列表：`id/title/message_count/last_active_at`，按最近活动排序 |
| POST | `/api/conversations` | `{title?, topic?}` | `{id,title,topic}` |
| POST | `/api/conversations/:id/units` | `{node_id?, teaching_mode?}` | unit + 今日 plan + profile memory；mode 仅接受 explain/quiz/interview/review |
| PATCH | `/api/units/:id/mode` | `{mode}` | 切换会话模式；清空 active question |
| POST | `/api/plan-items` | `{date, activity, target_minutes?, node_id?}` | 新增计划项 + 最新 plan |
| PATCH | `/api/plan-items/:id` | `{date?, activity?, target_minutes?, status?, node_id?}` | 修改计划项 + 最新 plan |
| DELETE | `/api/plan-items/:id` | — | 删除计划项 + 最新 plan |
| POST | `/api/plan-change-requests/:id/confirm` | — | 应用 agent 提议的计划变更 + 最新 plan |
| POST | `/api/plan-change-requests/:id/reject` | — | 拒绝 agent 提议 |
| POST | `/api/units/:id/turns` | `{text}` | `TurnResult` |
| GET | `/api/conversations/:id/state` | — | conversation/units/turns/messages/memory/plan/plan_requests；messages 含正文、role、intent、citations |
| GET | `/api/materials` | — | active 材料列表（含 collection / ingest 状态；`role=artifact` 也返回，UI 过滤） |
| POST | `/api/materials` | multipart `files` + `?collection=&source_folder=` | 202 + per-file status + `ingest_run_id`；异步 worker 解析/切块/embedding |
| GET | `/api/library/tree` | — | collection → documents |
| GET | `/api/materials/:id/tree` | — | material → chapter → section（含 chunk_count） |
| POST | `/api/materials/:id/reingest` | — | 202 + 新 ingest run；失败/重建索引用 |
| PATCH | `/api/materials/:id` | `{role}` | course / reference / artifact |
| DELETE | `/api/materials/:id` | — | 软删除（`deleted_at`） |
| POST | `/api/materials/:id/restore` | — | 恢复软删除 |
| GET | `/api/ingest-runs/:id` | — | run 状态 + events |
| POST | `/api/retrieval/preview` | `{query, node_id?, top_k?}` | RAG v3 诊断：coverage/hits/sections/citations/meta |
| POST | `/api/tts` | `{text}` | `audio/mpeg`；Breezeblue 非流式兼容路径 |
| POST | `/api/tts/stream` | `{text}` | `audio/pcm` 流；Breezeblue 流式 TTS |
| POST | `/api/units/:id/turns/stream` | `{text}` | SSE：`start` / `delta` / `done` / `error` |
| GET | `/api/health` | — | `{ok,db,kb:'v3',embedding,calibrated,thresholds,rerank,retrieval,at}` |
| GET | `/agent` | — | 调试台 HTML |

错误：

- `400 EMPTY_TEXT`：空回合文本。
- `400 TURN_FAILED`：runtime 抛错。
- `400 INVALID_MODE`：模式不是 explain/quiz/interview/review。
- `400 INVALID_DATE / INVALID_ACTIVITY / INVALID_MINUTES / INVALID_STATUS`：计划项校验失败。
- `404 UNIT_NOT_FOUND / PLAN_ITEM_NOT_FOUND / PLAN_CHANGE_NOT_FOUND`。
- `404 CONVERSATION_NOT_FOUND`。
- `413 UPLOAD_FAILED`：上传超限/读取失败。
- `500 SERVER_ERROR`：兜底。

**未实现**：鉴权、Origin allowlist、per-run token、CORS、请求 ID、abort/cancel。

### 8.1 TurnResult

```json
{
  "turn_id": "t_...",
  "phase": "explain",
  "mode": "explain",
  "preface": "我先从你的材料里找一下…",
  "answer": "用人话说：…",
  "speech": "我先按你材料里的说法讲…",
  "affect": "thinking",
  "citations": [
    {
      "material_id": "m-rag",
      "material_title": "RAG 与知识库",
      "chapter": "第 2 章 RAG 基础",
      "section": "2.2 检索增强生成",
      "page": 18,
      "quote": "RAG 先从材料里检索相关片段…"
    }
  ],
  "warnings": [],
  "llm": {
    "mode": "mimo",
    "model": "mimo-v2.6-flash",
    "usage": { "prompt_tokens": 513, "completion_tokens": 99, "total_tokens": 612 },
    "latency_ms": 4876
  },
  "command": null,
  "agent": { "action": "teach", "score": null, "passed": null },
  "active_question": null,
  "pending_plan_change": null,
  "trace": {
    "phase": "explain",
    "preface": "…",
    "steps": [
      { "step": 1, "tool": "search_materials", "status": "ok", "latency_ms": 2, "args": {}, "result": [] }
    ],
    "events": [],
    "elapsed_ms": 4919,
    "llm": {}
  },
  "memory": { "unit": {}, "conversation": {}, "profile": {} },
  "plan": [],
  "budget": { "max_steps": 3, "steps": 2, "elapsed_ms": 4919 }
}
```

注意：

- `budget.max_steps` 目前只是**报告值**；runtime 没有通用循环，也没有强制 3 步/5s 预算。
- `trace.steps` 包含完整结果，可能较大；调试用途。
- `command` 只在 `phase=command` 时有值；UI 目前只显示，不执行停止/重复。

## 9. 观察与 trace

- 每次回合写 `turn_events`：`turn_start`、`route`、`preface`、`tool_call`、`llm_compose`、`compose`、`turn_done`。
- `tool_calls` 记录工具名、参数、状态、延迟；`tokens_in/out/cost_usd` 当前为 0（MiMo usage 只在 `turn_events.llm_compose`/响应里）。
- 响应 `budget.elapsed_ms` 是从 `runTurn` 开始到返回的墙钟时间。
- 没有集中日志/请求 ID/指标导出；Fastify `logger: false`。

## 10. 安全与约束

- 仅绑定 `127.0.0.1`；无鉴权，任何本机进程都能调用。
- `.env` 存 MiMo/Breeze key；`.env` 已 gitignore；不要提交。
- 上传限制：单文件 100MB、一次最多 40 个；允许 `.pdf/.md/.txt/.html/.htm/.pptx`。
- 上传文件存 `data/artifacts/<hash前两位>/<hash>.<ext>`；内容哈希去重；`artifacts.path` 是绝对路径（迁移 worktree 时需要改写）。
- PDF 只做文本层（`pdfjs-dist`）；无 OCR、无扫描件、无文件内容执行。
- 当前不面向生产/多用户。

## 11. 已实现 / Mock / 未实现

| 能力 | 状态 |
|---|---|
| 会话模式（教学/测验/模拟面试/复习） | ✅ 已实现；`teaching_mode` 由 mode API 显式切换 |
| `turns.intent` + `teaching_mode` 分离 | ✅ 已实现；intent 是每回合 route，teaching_mode 是会话模式 |
| 有界学习循环（出题 → 评分 → 补讲/下一题） | ✅ 已实现；不是通用 agent 循环 |
| 每回合 messages/tool_calls/events/trace | ✅ 已实现 |
| 记忆读写（unit/conversation/profile） | ✅ 已实现 |
| 计划读取 | ✅ 已实现 |
| `update_plan` 写 pending + 确认/拒绝 | ✅ 已实现；quiz/interview/review 答错时 runtime 调用 |
| 计划结构化编辑（增删改） | ✅ 已实现 |
| MiMo explain/chat + fallback | ✅ 已实现 |
| 非流式 Breezeblue TTS + 播放/口型/呼吸 | ✅ 已实现（兼容路径） |
| 流式文本（SSE）/ 流式 TTS（PCM） | ✅ 已实现；按句缓冲、单并发预取、连续调度 |
| 对话 dock 收起 / 放大 / 隐藏 | ✅ 已实现 |
| 引用持久化 / 空状态 | ✅ 已实现；每条 assistant message 保存 citations |
| 真实知识库检索 | ✅ RAG v3：SQLite + FTS5 + bge-m3 + reranker + coverage/引用 |
| 真实联网 | ❌ 已延期（ADR-0001）；Agent 不调用 `search_web`，不静默兜底 |
| 测验/面试评分 | ✅ 真实测验走 5 题生成 + DeepSeek 独立评分；旧 fixture 评分仍保留为兼容路径；无自动 mastery 更新 |
| 通用工具循环 / 预算强制 | ❌ 固定分支，无通用循环 |
| 流式输出 / ASR | ❌ ASR 未接；文本/语音输出已流式 |
| 语音输入 | ❌ 点击说话仍是占位 |
| 对话刷新恢复 / 跨会话切换 | ✅ 同会话刷新恢复（localStorage + `state.messages`）；无本地会话时回退最近一条有消息的对话；❌ 显式会话切换 |
| 鉴权 / Origin / token | ❌ |
| 成本记录/预算执行 | ❌ tokens/cost 为 0 |
| 评测 harness | ✅ 检索 holdout/校准；出题质量与评分一致性脚本（需 judge key） |

## 12. 已知行为细节（容易误判）

1. **不是通用 agent 循环**：`budget.max_steps=3` 是报告常量；quiz/interview/review 是有界状态机（出题 → 评分 → 补讲/下一题），但仍是固定分支，不是自由规划。
2. **`explain` 的检索范围**：知识类问句走 `search_materials`（RAG v3）；`node_id` 有映射时 scope 到该节点，否则全库并在 warnings 里标 `MAPPING_ABSENT`。没有命中时明确说“材料里没讲”，**不再联网**。
3. **coverage 决定回答**：`full` 用引用正常回答；`partial` 只回答材料覆盖的部分并说明缺口；`zero` 不返回 hits/citations。追问会继承上一轮问题。
4. **计划变更需要确认**：quiz/interview/review 答错时 `update_plan` 写 pending；`POST /api/plan-change-requests/:id/confirm` 才写 `study_plan_items`；`plan` phase 仍只读。
5. **`command` 的实际副作用**：`skip` 清空当前题，测验/面试/复习模式下会直接出下一题；`repeat` 重念当前题；`stop` 清空当前题。停止 TTS 仍由前端 command 文案触发，不是 runtime 控制音频。
6. **模式决定默认行为**：会话模式为 quiz/interview/review 时，除 command/plan 外的输入按当前题答案处理；有 active question 时优先评分。explain 模式下 `review` 关键词仍只做记忆召回，不进入复习循环。
7. **评分是独立的**：真实测验由 `server/quiz.mjs` 调用 DeepSeek Flash 评分，8s 预算、失败 `SCORE_UNAVAILABLE`、不写 attempt；旧 `score_answer` 关键词评分只服务 fixture 兼容路径。材料重入库导致 source chunk 消失时，旧题判 `stale`，不会静默复用。
8. **MiMo `affect` 未被使用**：`runTurn` 用 `affectFor(phase)`；`mimoCompose` 返回的 affect 被忽略。
9. **LLM 降级**：`LLM_MODE=mimo` 且 key 存在时先试 MiMo；失败回退 mock 并写 `MIMO_FALLBACK`。`OLLAMA_CHAT_MODEL` 非空时作为第二个 provider。
10. **messages 随 state 返回**：`GET /api/conversations/:id/state` 返回消息正文（含 role、intent、citations），AgentSidebar 启动时优先从 localStorage 恢复 conversation/unit，刷新后继续同一会话并回放完整 transcript。
11. **启动逻辑**：`AgentSidebar` 先尝试恢复 localStorage 里的 conversation/unit；失败或不存在时，从 `GET /api/conversations` 取最近一条 `message_count > 0` 的对话恢复；都没有才新建 conversation/unit。
12. **MiMo 对话上下文**：`getUnitContext` 读取最近 6 轮 turn，`runTurn` 把它们作为 `history` 传给 MiMo，拼在系统提示与当前用户消息之间；mock compose 不消费 history。
13. **上传文件参与检索**：上传后进入异步 ingest worker（extract → structure → chunk → embed → index）；`ready` 后才可检索。`role=artifact` 不参与检索，`deleted_at` 为软删除。

## 13. 验证方式

```bash
npm run build
node scripts/agent-smoke.mjs
node scripts/agent-mode-smoke.mjs
# 需要服务已启动：npm run stack
node scripts/agent-http-smoke.mjs
node --env-file-if-exists=.env scripts/check-mimo.mjs
```

当前 smoke 覆盖：

- conversation/unit 创建；
- 5 个回合（explain/plan/review/quiz/command）持久化；
- 10 条 user/assistant messages 按回合顺序持久化；
- `getUnitContext().recentTurns` 能读回最近 6 轮；
- `listConversations` 返回 `message_count` 与最近活动时间；
- explain 的材料命中与引用；
- command 分支与 `turns.intent`；
- `teaching_mode` 不被 command 覆盖；
- memory/plan 写入；
- 模式 smoke：quiz 出题、评分、答错补讲 + 计划提议、答对下一题、interview 启动、模式持久化；
- 计划 smoke：pending 确认落库、计划项增删改。

## 14. 演进规则

- **保持 `TurnResult` 向后兼容**：新增字段可选；不要改已有字段含义。
- **新增 mode**：必须同时更新 `route`、`compose`、`turns.intent`/`teaching_mode` 规则、UI 文案映射、smoke。
- **替换检索**：`search_materials` 的输出形状保持 `coverage/hits/sections/citations/meta`；hit 保留 `chunk_id/material_id/material_title/chapter/section/heading_path/text`。不要绕过 RAG v3 直接读 chunks。
- **加新格式**：先在 `server/kb/extract.mjs` 增加抽取器并补 `formats.test.mjs`；入库走异步 worker，不要在主线程阻塞。
- **改阈值/rerank**：用 `scripts/calibrate-retrieval.mjs` 生成 calibration；不要手改 `calibrations` 表。
- **接真实 quiz**：`start_quiz` 只返回 public question；评分走独立 `score_answer`；mastery 仍由用户确认。
- **接语音层**：语音层只消费 `TurnResult`（`preface/affect/display_text/speech`），不要 import agent 内部状态。
- **加鉴权/远程**：必须同时加 Origin/token/CORS；当前 localhost-only 是临时状态。
- **加通用工具循环**：必须先有工具 schema/预算/trace/eval；不要在没有这些的情况下把固定分支改成自由循环。

## 15. 非目标

- 通用 agent 框架、多 Agent、任意代码执行。
- 外部联网补充（ADR-0001 延期；当前只做材料优先，不静默兜底）。
- OCR / 扫描 PDF / 图表结构化（RAG v3 只做文本层）。
- 语音 ASR；TTS 已实现。
- 生产部署、多用户、远程访问。
