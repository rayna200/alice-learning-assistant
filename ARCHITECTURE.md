# 架构说明（Alice Digital Human）

本文描述 v0.1.0 的**已实现架构**，与 `docs/design/current-v3.md` 等历史设计契约存在部分差异的地方会在“当前实现边界”中标明。

## 1. 总览

```mermaid
flowchart TB
  subgraph Browser["浏览器（client/）"]
    UI["React 19 + TypeScript + Vite"]
    Sidebar["AgentSidebar<br/>对话 / 模式 / 目标与计划 / 测验 / 侧栏"]
    Library["/library 材料管理"]
    Avatar["AliceViewer<br/>Three.js + VRM + TTS 队列"]
    Vad["连续听 VAD<br/>client/src/avatar/vad.mjs"]
    Proactive["待机主动性<br/>client/src/agent/proactive.mjs"]
  end

  subgraph BFF["Fastify BFF（server/index.mjs）"]
    REST["REST API /api/*"]
    SSE["/api/units/:id/turns/stream<br/>SSE 流式"]
    Idem["Idempotency-Key 幂等重放"]
  end

  subgraph Runtime["Agent Runtime（server/agent.mjs）"]
    Route["route() 意图路由"]
    Plan["计划状态机 / 两轮协商"]
    Quiz["测验流程 / 考点清单 / 评分"]
    Harness["有界工具循环 Harness<br/>Workcard + 工具 Registry"]
    Compose["provider 编排 + mock 兜底"]
    TurnPlan["TurnPlan 表情/动作"]
  end

  subgraph Domain["领域模块"]
    KB["kb/* 入库与检索"]
    QuizMod["quiz.mjs"]
    PlanMod["plan.mjs"]
    Memory["memory_summaries"]
    Goals["learning_goals / 快照"]
  end

  subgraph Infra["存储与外部"]
    SQLite[("SQLite: node:sqlite")]
    MiMo["MiMo LLM / Quiz / Plan / ASR"]
    DeepSeek["DeepSeek 评分"]
    Ollama["Ollama bge-m3"]
    Rerank["本地 ONNX BGE Reranker"]
    TTS["Breezeblue TTS"]
  end

  Sidebar --> BFF
  Avatar --> TTS
  Avatar --> MiMo
  Browser --> REST
  Browser --> SSE
  BFF --> Runtime
  Runtime --> Domain
  Domain --> SQLite
  Domain --> MiMo
  Domain --> DeepSeek
  KB --> Ollama
  KB --> Rerank
```

### 运行拓扑
- 单 Node.js 进程 + Vite 前端构建产物（`dist/`）
- Fastify 只监听 `127.0.0.1`（默认 `8787`）
- 浏览器不持有任何 provider Key；所有 LLM / ASR / TTS / embedding / scoring 调用经 BFF
- SQLite 文件默认 `data/agent-skeleton.db`，表结构在 `server/db.mjs` 内自动建表与增量迁移

---

## 2. 在线回合链路

`runTurn(db, { unitId, userText, ... })`（`server/agent.mjs`）是核心入口：

```mermaid
sequenceDiagram
  participant C as Client
  participant B as Fastify
  participant A as agent.runTurn
  participant K as KB/Retrieval
  participant M as LLM
  participant S as SQLite

  C->>B: POST /api/units/:id/turns/stream<br/>Idempotency-Key
  B->>B: 检查幂等键（done 重放 / pending 409）
  B->>A: runTurn(...)
  A->>S: createTurn / user message / turn_start
  A->>A: getUnitContext（目标快照 + 计划 + 记忆 + 最近回合）
  A->>A: route() + mode/activeQuestion/plan/topic 状态决策
  A->>S: turn route event / preface
  alt 教学/检查/闲聊 + 材料需求
    A->>K: 程序先检索 / Harness 工具循环
    K-->>A: hits + coverage + citations
    A->>M: 结构化 JSON 回答
    A->>A: 校验 JSON / 引用重建 / 兜底
  else 测验/计划/目标/命令
    A->>A: 状态机处理（出题/评分/计划/协商）
  end
  A->>S: message / tool_calls / turn_events / finishTurn
  A-->>B: TurnResult（answer/speech/affect/turn_plan/plan/...）
  B-->>C: SSE start / progress / delta / done
```

关键点：
- `route()`（`server/mock-llm.mjs`）做确定性意图路由；`plan` / `quiz` / `goal` / `command` 等状态由程序掌握
- 有界 Harness（`server/harness/*`）：Workcard、工具白名单、最多 3 次工具调用 / 3 轮模型 / 25s 回合预算；工具失败以数据形式返回模型
- 教学/材料回答优先程序先检索，模型输出 JSON 后由程序校验引用（`used_hit_indexes` / `used_chunk_ids`），不允许伪造引用
- Provider 失败时回退：LLM 有 mock 模板兜底；结构化输出校验失败修复或模板兜底
- `Idempotency-Key`：`idempotency_keys` 表记录待执行/完成结果；重复请求 replay SSE，不重复执行与记分
- 长结构化回答（计划方案 / 目标 / 考点清单）不再逐句流式送 TTS，改为完整文本即时展示 + 短语音摘要

---

## 3. 知识库与 RAG v3

### 3.1 入库流程（`server/kb/*`）

```text
上传文件
 → 内容哈希去重 / 原文件保存（data/）
 → 解析：md / txt / html / pptx / pdf（文本层）
 → 归一化 + 章节识别 → chapters / sections
 → chunk 切分（约 500–800 token，带 overlap）
 → Ollama bge-m3 embedding（1024 维）
 → SQLite 写入（L0–L5 / document_versions / chunks / embeddings）
 → FTS5 bigram 索引
 → 材料角色：course / reference / artifact（artifact 不参与检索）
```

- 支持文档版本、软删除、重入库、材料管理页 `/library`
- `materials` / `chapters` / `sections` / `chunks` / `document_versions` 等表在 `server/kb/schema.mjs`

### 3.2 检索流程（`server/kb/retrieval.mjs`）

```text
query
 → 向量召回（bge-m3 dense）
 + 词法召回（FTS5 bigram）
 → RRF 融合
 → section 聚合 / 去重（返回 section 上下文）
 → 可选本地 cross-encoder rerank（ONNX bge-reranker-v2-m3）
 → coverage 判定（校准阈值 full / partial / zero）
 → citations 校验（quote 必须是原文子串）
```

- 校准记录在 `calibrations` 表（模型 / 维度 / 阈值 / labels hash）
- 检索失败或零覆盖时有显式 warning 与兜底策略（通用知识标注 / 严格模式说明）

---

## 4. 目标、窗口快照与学习计划

### 4.1 目标归档与隔离

```text
learning_goals（status: active | archived）
  同一时刻仅一个 active；切换目标 = 归档旧 active + 新建 active

conversations.goal_snapshot_json = {
  goal_id, text, daily_minutes, captured_at
}
  对话创建时捕获当前 active 目标；旧窗口始终读取自己的快照
  旧窗口明确换目标仅更新当前窗口快照 + 全局 active
```

- `study_plan_items.goal_id`：计划按目标隔离；替换只作用于当前目标、今天及以后、`planned` 项，保留 `done/skipped` 与历史
- `quiz_sessions.goal_id`：答题与错题归属出题时目标，避免跨目标污染
- 换目标会清理当前窗口待确认计划状态与进行中题目 / 待确认考点

### 4.2 计划生成与协商（`server/plan.mjs`）

- 输入：窗口目标快照、每日分钟数、材料上下文、目标范围内错题
- 输出：3 个 7 天方案（错题补弱 / 材料顺序 / 项目练习）
- 3 个方案并行快模型生成；校验失败或超时自动使用确定性模板兜底
- 展示方案 → 用户回复 A/B/C → 只替换同 `goal_id` 下未来 `planned` 项
- 两轮协商：用户说“不想做 X” → 先记录目标并问原因 → 下一轮按原因生成 1–2 个替代 → 回复 1/2 确认后更新
- 状态保存在 `conversations.plan_state_json`

---

## 5. 测验系统（`server/quiz.mjs`）

### 5.1 深度测验

```text
开始测验
 → 生成 3–5 个考点清单（快模型 + 材料校验 + 兜底）
 → 用户确认 / 换一批 / 取消（pending_quiz_topics_json）
 → 确认后生成 5 题：5 种题型各 1 道
 → 逐题作答
 → DeepSeek 独立评分（score/band/missing_points/feedback）
 → quiz_attempts 落库
 → 低分：薄弱点记忆 + 计划变更建议
```

- 题型：`concept / business / tradeoff / cost_risk / metrics`
- validator：数量、题型唯一、题面形状、禁止程序员视角、来源 chunk 校验、answer_key/rubric 校验
- 评分独立：出题 MiMo，评分 DeepSeek（失败不回退 MiMo）
- 题目来源材料更新后通过 `quizQuestionIsStale` / `quizSessionIsStale` 作废

### 5.2 快速陪练

- 固定 3 题、3 种不同题型
- 材料优先；材料无覆盖时允许通识题并标注 `source_type: general`（不伪造引用、不判 stale）
- 生成：拆成 3 个并行单题请求（快模型，单题精简 schema，max 1000 tokens）
- 实测延迟从单次大请求 ~50s 降到 ~16–23s
- 答题 / 评分 / 错题回流复用深度测验同一套流程

---

## 6. 数字人、语音与待机主动性

### 6.1 VRM 数字人（`client/src/avatar/AliceViewer.tsx`）
- Three.js + `@pixiv/three-vrm` 加载 VRM 1.0
- 呼吸、眨眼、眼球跟随、口型（TTS 输出分析）
- `TurnPlan`：后端按 phase / quiz band 输出 affect / expression / motion；前端映射到表情与动作
- 存在状态：`idle / thinking / happy / wrong / sleepy`

### 6.2 语音输入
- **按住说话（PTT）**：AudioContext 采集 → 16k WAV → `/api/asr`（MiMo ASR）→ `alice:voice-text`
- **连续听（v1）**：
  - `client/src/avatar/vad.mjs` 纯状态机（可单测）
  - 200ms 噪声校准、120ms 起始 debounce、200ms 最短人声、800ms 端点静音、60s 单段上限
  - 200ms 最短人声与 800ms 端点均支持覆盖配置
  - 半双工门控：思考 / ASR / TTS 播放 / 队列非空时丢弃音频并 reset VAD，结束后自动恢复
  - 不做 AEC / 语音打断（点击结束或点击说话重置 TTS）
- TTS：Breezeblue `/api/tts/stream` 24kHz PCM 流式队列；句子级 `alice:sentence-start` 触发文字显示与口型

### 6.3 待机主动性（`client/src/agent/proactive.mjs`）
- 纯客户端状态机 / 计时器，不新增后台任务，不调用 LLM
- 空闲 60s → `alice:presence sleepy`；90s → 根据现有数据主动提示一次
- 优先级：今日未完成计划 → 待确认计划调整 → 薄弱点/上次卡点
- 防骚扰：每空闲周期 1 次、10 分钟冷却、处理/录音/TTS/后台不触发；任意交互唤醒重置
- 可关闭：`learner_profile.preferences_json.proactive_enabled`（默认 true），侧栏设置开关

---

## 7. 数据模型（核心表）

| 表 | 用途 |
|---|---|
| `learner_profile` | 偏好、全局弱项（默认空）、历史摘要（默认空） |
| `learning_goals` | 目标历史，active / archived |
| `conversations` | 对话窗口 + `goal_snapshot_json` + `plan_state_json` |
| `learning_units` | 学习单元 / 模式 / active_question_json / pending_quiz_topics_json / goal_id |
| `turns` / `messages` | 回合与消息（含 speech_text、citations_json） |
| `tool_calls` / `turn_events` | 工具调用与事件 trace / 延迟 / token / 成本字段 |
| `memory_summaries` | profile / conversation / unit 作用域记忆与 weak_points_json |
| `study_plan_items` | 计划项，含 `goal_id` |
| `plan_change_requests` | 答题后待确认计划变更 |
| `quiz_sessions` / `quiz_questions` / `quiz_attempts` | 测验会话（kind deep/quick + goal_id）、题目、尝试与评分 |
| `idempotency_keys` | 请求幂等键与结果重放 |
| KB 表 | `materials` / `chapters` / `sections` / `chunks` / `embeddings` / FTS5 / `calibrations` / `node_mappings` |

---

## 8. API 摘要

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 运行状态（embedding/rerank/calibration/harness/asr） |
| GET/PATCH | `/api/settings` | 语气 / 严格材料 / 主动提醒（`proactive_enabled`） |
| GET/POST | `/api/goals`、`/api/goals/switch` | 目标历史、当前 active、切换并更新窗口快照 |
| GET/POST | `/api/conversations`、`/api/conversations/:id/state`、`/api/conversations/:id/units` | 对话 / 状态恢复 / 单元创建 |
| POST | `/api/units/:id/turns`、`/api/units/:id/turns/stream` | 文本回合（同步 / SSE 流式 + 幂等） |
| PATCH | `/api/units/:id/mode` | 教学 / 测验 / 面试 / 复习模式切换 |
| GET/POST/PATCH/DELETE | `/api/plan-items` 等 | 计划 CRUD |
| POST | `/api/plan-change-requests/:id/confirm\|reject` | 计划变更确认/拒绝 |
| POST | `/api/asr` | 语音识别（multipart wav） |
| POST | `/api/tts/stream` | TTS 流式音频 |
| GET/POST/DELETE | `/api/materials` 等 | 知识库材料管理 |
| GET | `/library` | 材料管理页 |

---

## 9. 关键设计决策

| 决策 | 原因 |
|---|---|
| 程序拥有学习状态机，模型只做工单内局部决策 | 可复现、可恢复、评分独立、进度不可被模型绕过 |
| 出题与评分模型分离（MiMo vs DeepSeek） | 避免自评偏差；评分不回退出题模型 |
| 材料优先 + coverage + 引用校验 | 降低幻觉，材料未覆盖显式标注 |
| 窗口目标快照 + 归档 | 旧对话保持历史语境；换目标不污染旧窗口 |
| `goal_id` 隔离计划与测验 | 多目标历史并存但当前只有一个 active |
| 结构化 JSON 校验 + 修复 + 模板兜底 | 模型不稳定时保持可用 |
| 计划 / 快速陪练并行请求 | 快模型单次大输出慢，拆并行显著降低尾延迟 |
| 连续听用本地 VAD + 既有 HTTP ASR | 不改后端协议与 runTurn；可测试、可回退 PTT |
| 待机提醒纯客户端 | 无后台常驻任务、无额外 LLM 成本、可一键关闭 |

---

## 10. 当前实现边界（如实记录）

- 连续语音第一版是**本地能量 VAD + HTTP ASR**，不是 `docs/design/current-v3.md` 里规划的 WebSocket 连续会话；没有 AEC、语音 barge-in、服务端 VAD
- `concept-map.yaml`、`node_state`、`mastery_events`、`review_events` 存在设计/部分表结构，但尚未接入学习流程
- 联网搜索延期（ADR-0001）；当前不抓取网页
- 记忆：修复了 Q/K/V 种子污染与全局 weak_points 传播，但摘要仍为覆盖写，复习调度未系统化
- 运行体检 / 成本账本 / 多用户 / 登录鉴权 / 远程部署未实现
- 测试：58 个后端与纯逻辑测试 + 人工浏览器验收；无前端 E2E 自动化
- 前端打包 chunk 超过 500KB（Vite 仅告警）
