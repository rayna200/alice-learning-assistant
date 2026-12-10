# Agent Infrastructure Design v1（DRAFT）

Date: 2026-12-09（2026-12-10 注：RAG v3、真实出题/评分已合并实现；本文仍描述未实现的目标架构）
Status: **DRAFT — for review**（未锁定；确认后再进入 LOCKED）
Scope: 数字人的"大脑"层：学习运行时、工具、存储、UI 事件。
Related: `docs/design/current-v3.md`（语音/学习 UI 底座）、`docs/design/knowledge-retrieval-v3.md`（已实现）、`docs/design/grounded-quiz-v1.md`（已实现）、`openspec/changes/add-continuous-voice-input/`。

> 本文档只讨论设计与契约，不包含实现代码、SQL DDL 或 TypeScript 签名。schema 在评审通过后再锁定。

## 1. 问题定义

### 1.1 产品层

现在的爱丽丝能完成"一次受控的问答/学习回合"，但她的"智能"只存在于一次 LLM 调用里：

- 不能决定这一轮该讲解、检查理解、出题、复习，还是先追问；
- 不能决定用材料、联网还是通用知识；
- 不记得上次卡在哪、当前学习计划是什么；
- 不会跨会话规划"今天/本周先学什么"。

体验上更像"会说话的 RAG + 测验"，不像"陪你学的 agent"。

### 1.2 工程层

v3 是一条固定管线。每加一个能力（联网、记忆、出题、来源选择），就要在主链路上加分支；每轮为什么这么答没有结构化记录，无法复盘/评测；没有步数/时间/成本预算，agent 循环可能挂起或烧钱；没有工具结果/trace/memory 的规范化存储。结果是"能 demo，但加不动、测不了、复盘不了"。

### 1.3 要解决的具体问题

给数字人一个**有边界、可观测、可评测的决策层**：

- 一个回合内做少量关键决策：意图/阶段、来源、是否澄清、工具、停止条件；
- 一个会话内维持学习状态：当前节点、掌握度、上次卡点、学习计划；
- 每次决策留下结构化 trace，能 replay/eval；
- 新增能力以 Tool 形式接入，不改主链路。

### 1.4 边界

单用户、本地、中文优先、语音优先、学习域；薄运行时（每回合最多 3 次工具调用，不做开放式规划）；不做通用 agent、多 Agent、任意代码执行、长时自主任务；agent 路径目标 ≤5s，简单路径保持快。

### 1.5 成功标准

- 来源选择正确：材料优先，材料外不冒充材料；
- 材料外不编造；联网必须带来源；
- 记得上次卡点、当前学习计划、掌握度；
- 复杂回合 ≤5s，简单回合明显更快；
- 每轮有结构化 trace，可 replay/eval。

## 2. 用户可感知的变化

1. **从"每次重新开始"到"她记得"**：记得上次卡点、当前学习计划、掌握度、测验弱点。
2. **从"问答"到"带着你学"**：讲解 → 检查理解 → 出题 → 反馈 → 复习/下一节点。
3. **从"一个答案"到"有来源、有边界"**：材料（引用）/ 通用知识 / 联网（URL + 时间）明确标注；材料没讲就承认。
4. **从"等结果"到"有回应地等"**：1 秒内先给短 preface/安抚，表情切到 thinking/curious；然后流式答案。
5. **从"猜"到"先问清楚"**：指代不清时只问一个澄清问题。
6. **从"黑盒"到"可复盘"**：界面显示来源/引用和学习记录；原始工具调用/思维链不展示。

**不会感知到的（明确不做）**：后台自主任务、全网自由漫游、任意代码执行、多 Agent、原始思维链、完美记忆、无限上下文。

## 3. 影响范围

### 3.1 新增模块

- `server/src/agent`：状态机、决策点、工具注册表、预算/取消、trace。
- `server/src/tools`：材料检索、联网、抓取、计划、记忆、测验入口。
- `server/src/plan`：周目标、每日排程、完成状态、确认流。
- `server/src/memory`：会话摘要、上次卡点、测验弱点、偏好读取。
- `shared/agent-events.ts`：agent 相位、来源、计划/记录事件。

### 3.2 存储

见 §5。新增 `learner_profile`、`conversations`、`learning_units`、`voice_sessions`、`turns`、`messages`、`tool_calls`、`artifacts`、`events`、`memory_summaries`、`study_plans`、`study_plan_items`、`eval_runs`；quiz 表继续使用并关联到 learning unit。

### 3.3 对 v3 的改动

- 语音/学习链路增加 `working` 相位、`phase/affect` 输出、preface/流式、来源标签、计划/记录侧边栏。
- VAD/端点/半双工门控/TTS/quiz 评分不变；v3 仍是语音/UI 底座。

### 3.4 不变

- 语音输入 / VAD / 端点 / 半双工门控；
- 测验评分独立（DeepSeek）、mastery 手动、概念地图；
- 本地安全、Origin/token、上传限制；
- 无通用 agent/多 Agent/代码执行。

### 3.5 知识库

PDF/md/txt/HTML、约 40 章、分次导入、文本型 PDF；详细设计放 `knowledge-base-v1.md`，本文档只定义 `search_materials` 工具契约与来源类型。

## 4. 决策记录

| ID | 决策 | 状态 |
|---|---|---|
| D-001 | agent 定位 = 学习编排 + 互动陪伴，不是通用 agent | 已定 |
| D-002 | 薄运行时：状态机 + 工具调用 + 会话，不造通用框架 | 已定 |
| D-003 | agent 路径可等 ~5s，但必须有 preface/流式/情绪安抚；简单路径保持快 | 已定 |
| D-004 | 中文优先；中文提问、双语检索、官方文档优先、中文回答 | 已定 |
| D-005 | RAG/联网是 Tool，不是固定管线；材料优先，联网兜底并标来源 | 已定 |
| D-006 | 并行开发前先定共享契约：Tool/Provenance/Trace/Budget/EvalCase | 已定 |
| D-007 | agent 存储规范化（run/step/artifact/memory/eval） | 由 D-019/D-024 取代 |
| D-008 | 工具可见性：显示来源/引用和学习记录，不显示原始工具调用/思维链 | 已定 |
| D-009 | 最小决策集：意图/阶段 → 来源 → 是否澄清 → 工具 → 停止 | 已定 |
| D-010 | 跨会话记忆 + 学习计划 | 已定 |
| D-011 | 情绪/陪伴：runtime 输出 `phase/affect`，persona/UI 执行安抚语和表情 | 已定 |
| D-012 | 成功指标：来源选择、材料外不编造、记得上次卡点、复杂回合 ≤5s | 已定 |
| D-013 | 材料：PDF/md/txt 为主，可能 HTML；约 40 章，分次导入 | 已定 |
| D-014 | 记忆只存会话摘要 + 计划 + 掌握度 + 测验弱点；不做个人画像 | 由 D-023 修订 |
| D-015 | 学习计划 = 下一节点 + 本周目标 + 日历式每日排程 | 已定 |
| D-016 | 主动性 = 轻建议 + 你可改，不强推 | 已定 |
| D-017 | 主界面是数字人；计划/记录/来源在侧边栏，不做主聊天窗口 | 已定 |
| D-018 | PDF 只支持文本型，扫描件/OCR 不做 | 已定 |
| D-019 | 以四层为规范：learner_profile → conversation → learning_unit → turn | 已定 |
| D-020 | `turn` = 一次输入输出交换；messages 挂在 turn 下 | 已定 |
| D-021 | `learning_unit` = 一次 20 分钟目标学习单元，带 teaching_mode、5 题进度、单元分数 | 已定 |
| D-022 | `conversation` 可切换、长期保留；侧边栏有对话列表/切换 | 已定 |
| D-023 | 修订 D-014：不做身份画像，但要做**学习档案**（偏好、薄弱点、学习历史摘要） | 已定 |
| D-024 | 存储层级按 D-019 重组 | 已定 |
| D-025 | 20 分钟是目标时长，不是硬计时；一个学习单元可含多次语音会话 | 已定 |
| D-026 | 学习偏好 v1 只做手动设置，不做行为推断 | 已定 |
| D-027 | `turn` = 一次输入输出交换；user/assistant 消息挂在 turn 下 | 已定 |
| D-028 | `conversation` = 侧边栏可切换的主题线程；同一时间只有一个活跃对话 | 已定 |
| D-029 | trace 存结构化工具调用/决策 + 30 天调试载荷 | 已定 |
| D-030 | 大产物存 `data/artifacts/`，DB 只存元数据 | 已定 |
| D-031 | 保留：对话/单元/回合长期；artifacts 14 天；debug 30 天；音频不落盘 | 已定 |
| D-032 | 计划：用户直接编辑生效；agent 建议先 pending，确认后才改 | 已定 |
| D-033 | 内部 mode 保留 explain / check / quiz / review / plan / chat，新增 command；UI 文案映射；语音层单独 | 已定 |

## 5. 存储模型

### 5.1 层级

```
learner_profile                 长期、跨对话
  └── conversations             可切换、长期保留
        └── learning_units      20 分钟目标；可含多次 voice session
              ├── voice_sessions  技术层：一次开麦/关麦
              │     └── turns     一次输入输出
              │           ├── messages（user / assistant）
              │           ├── tool_calls
              │           └── events / trace
              └── quiz_sessions / quiz_attempts
study_plans / study_plan_items  周目标 + 每日排程
memory_summaries                scope: profile / conversation / unit
```

`voice_sessions` 不是用户可见的第五层；它只是 learning unit 的技术容器，用来支持"一个单元多次开麦"和恢复。

### 5.2 实体与归属

| 实体 | 归属 | 关键字段 | 生命周期 |
|---|---|---|---|
| `learner_profile` | agent | 偏好、薄弱点汇总、学习历史摘要 | 长期 |
| `conversations` | agent | 标题、当前主题、状态、摘要 | 长期，可归档 |
| `learning_units` | agent | conversation_id、node_id、teaching_mode、target_minutes=20、status、score_summary | 一次单元 |
| `voice_sessions` | voice | unit_id、started/ended、end_reason | 技术层 |
| `turns` | agent | unit_id、voice_session_id、mode、intent、status、trace_ref | 一次输入输出 |
| `messages` | agent | turn_id、role、text、speech_text、citations_json | 随 turn |
| `tool_calls` | agent | turn_id、step_no、tool、args、result_ref、status、latency、tokens、cost | 随 turn |
| `artifacts` | shared | hash、kind、source_url、source_tier、fetched_at、content_path | 内容寻址 + TTL |
| `events` | voice/agent | turn_id、type、ts、payload | 随 turn |
| `memory_summaries` | agent | scope、scope_id、summary、weak_points | 长期/中期 |
| `study_plans` / `study_plan_items` | plan | 周目标、日期、node_id、activity、target_minutes、status、source、confirmed | 周/日 |
| `quiz_sessions` / `quiz_attempts` | learning | unit_id、node_id、题目、score、feedback | 随 unit |

### 5.3 规范化规则

1. **一个实体只有一个 owner**：知识库管 materials/chunks/embeddings；agent 管 conversation/unit/turn/tool/trace/memory；quiz 管题目和评分；profile 是共享只读视图。
2. **查询/约束字段用列，payload 用 JSON**。
3. **大产物不进数据库**：网页正文、抓取结果、长 tool result 存 `data/artifacts/<hash>`；DB 只存 hash、来源、抓取时间、路径；不存原始音频。
4. **trace 只存结构化决策和工具调用**；prompt/completion 调试载荷可选，保留 30 天。
5. **幂等**：turn_id、tool_call_id 唯一；重试不产生重复回合。
6. **来源**：每个材料/网页/工具结果都带 source、URL、fetched_at、trust tier。
7. **版本**：schema_version、prompt_version、tool_schema_version。
8. **保留策略**：profile/conversation/unit/turn 长期；artifacts 14 天；debug 30 天；音频不落盘。

补充：`turns.intent` 记录本回合路由（含 command）；`learning_units.teaching_mode` 记录会话模式，只由 `PATCH /api/units/:id/mode` 修改。当前实现的会话模式是 `explain/quiz/interview/review`；`check/plan/chat/command` 属于 per-turn intent，不是会话模式。

## 6. 回合骨架（两张图）

**分层原则**：Agent 服务层不拥有 preface/TTS/affect；它只产出 `TurnResult`。语音层消费 `TurnResult`，后续接。

### 6.1 Agent 回合骨架（实现重点）

```mermaid
flowchart TD
    U["turn input<br/>session_id + text"] --> L["SessionStore.load<br/>conversation · unit · profile · plan · 上次卡点"]
    L --> R{"mode route<br/>explain / check / quiz / review / plan / chat / command"}
    R -->|"explain / check"| T1["teach skill<br/>search_materials"]
    T1 --> CG{"材料覆盖够吗？"}
    CG -->|"够"| A["compose answer<br/>citations + phase/affect"]
    CG -->|"不够 / 部分"| TL["bounded tools<br/>search_web / fetch_url<br/>≤3 步 / 5s"]
    TL --> A
    R -->|"quiz"| T2["quiz skill<br/>start_quiz → score_answer → feedback"]
    T2 --> A
    R -->|"review"| T3["review skill<br/>recall → 复习建议"]
    T3 --> A
    R -->|"plan"| T4["plan skill<br/>get_plan / update_plan(pending)"]
    T4 --> A
    R -->|"chat"| T5["chat skill<br/>直接回答；材料问题走 explain"]
    T5 --> A
    R -->|"command"| T6["command handler<br/>skip / repeat / stop"]
    T6 --> A
    A --> TR["assemble TurnResult<br/>display_text · speech · citations · affect · trace"]
    TR --> C["SessionStore.commit<br/>message + trace + memory/plan"]
    C --> O["return TurnResult"]
```

规则：

1. `command` 是控制分支，不是学习阶段；由规则/关键词处理，不交给 LLM 决策。
2. `quiz` 只产出 score/feedback + **掌握度建议**；mastery 仍由用户确认，不自动写。
3. `teach` 包含 `check`（检查理解）；`check` 用材料检索，但不替用户作答。
4. `chat` 不检索；知识问题应路由到 `explain`。
5. `teach` 的快路径：材料够 → 直接 compose，不走工具循环；不够/部分 → 最多 3 步 web/fetch，5s 预算。
6. `SessionStore.commit` 统一写 message + trace + memory/plan；不再单独"更新记忆"。
7. `compose answer`（LLM 生成）和 `assemble TurnResult`（组装返回）是两步，不合并。

### 6.2 语音表现层（保留，后续接）

```mermaid
flowchart LR
    TR["TurnResult"] --> P["preface ≤1s<br/>安抚/说明"]
    P --> S["stream display_text"]
    S --> T["sentence splitter → TTS"]
    T --> V["avatar affect / lip sync"]
```

语音层不是 agent 骨架的一部分；它读取 `TurnResult` 的 `phase/affect`、`display_text`、`speech`，负责 preface、流式、TTS、口型。这样才能保证 agent 骨架在纯文本模式也能跑。

## 7. 运行时细节

### 7.1 阶段

**Agent 服务层**：`intake`（SessionStore.load）→ `route`（mode route）→ `skill`（teach / quiz / review / plan / chat / command）→ `tool loop`（仅 teach 的复杂路径，≤3 步）→ `compose`（生成回答）→ `assemble TurnResult` → `commit`（message + trace + memory/plan）→ return。

**语音表现层**（后续）：`preface` → `stream display_text` → `TTS` → `affect / lip sync`。`speak` 不再属于 agent 核心。

### 7.2 决策分配

| 决策 | 由谁做 | 理由 |
|---|---|---|
| 意图/阶段 | LLM + 规则兜底 | 需要语义，但可用确定性规则约束 |
| 来源优先级 | 规则 | 材料 > 联网 > 通用知识，必须可预测 |
| 是否澄清 | LLM + 阈值 | 只允许问一个澄清问题，避免盘问 |
| 工具选择 | LLM 提案 + 运行时校验 | 工具必须在注册表内，参数 schema 校验 |
| 停止条件 | 规则 | 步数/时间/覆盖率为硬约束 |
| 命令识别 | 规则/关键词 | skip / repeat / stop 不应交给 LLM |
| 掌握度更新 | 用户确认 | quiz 只给建议，不自动写 mastery |
| 计划修改 | 用户确认 | 不静默改计划 |

### 7.3 工具契约

| 工具 | 输入 | 输出 | 超时 | 权限/来源 |
|---|---|---|---|---|
| `search_materials` | query、node_id?、top_k=6 | chunks + citations | 500ms | 只读；材料 |
| `search_web` | query、lang=zh、source_tier? | 结果列表（URL/标题/摘要/时间） | 3s | 外部；不可信 |
| `fetch_url` | URL | 抽取正文 + artifact | 5s | 外部；不可信 |
| `get_plan` | range | 周目标/每日项 | 100ms | 只读 |
| `update_plan` | change | pending 变更 | 100ms | 写入；需确认 |
| `recall` | scope、query | 摘要/弱点/上次卡点 | 200ms | 只读 |
| `remember` | note、scope | memory item | 100ms | 写入 |
| `start_quiz` | node_id | quiz 状态 | 100ms | 写入；独立 UI |
| `score_answer` | quiz_session_id、answer | score / feedback / missing_points | 8s | 写入；DeepSeek 独立评分 |

### 7.4 预算与 trace

- 每次 agent 路径：最多 3 次工具调用、5s 总预算、1 次澄清、1 次重试/工具。
- 每次 turn 记录：phase、tool_calls、latency、tokens、cost、citations、source_tier、错误码。
- trace 不存隐藏思维链；调试载荷 30 天。

## 8. UI 与事件

- **主画面**：数字人 + 字幕/气泡 + 表情/语气 + 聆听/思考/说话状态。
- **侧边栏**：对话列表/切换、今天/本周计划、学习记录、来源/引用。
- **不显示**：原始工具调用、思维链；用户看到的是"她在查/她在想"和来源/记录。
- **计划**：用户直接编辑；agent 建议先 pending，确认后才改；agent 可标记完成。
- **对话**：主题线程可切换；同一时间只有一个活跃对话；播报/记忆/计划跟随当前对话。
- **Phase 文案映射**（内部枚举不变）：`explain` → 教学/答疑，`check` → 检查理解，`quiz` → 测验，`review` → 复习，`plan` → 计划，`chat` → 闲聊，`command` → 命令。
- **语音层**：agent 只产出 `TurnResult`；preface / TTS / affect 由后续语音层消费，不在 agent 骨架内。

## 9. 评测与验收

- 工具选择准确率；来源选择正确率；引用忠实度；材料外不编造。
- 记忆召回：上次卡点、当前计划、掌握度。
- 计划遵循：建议不静默改；完成状态正确。
- 延迟：快路径 ≤2s；agent 路径 p50 ≤5s；preface ≤1s。
- 对话切换：上下文/计划/记忆不串。
- 验收：10 轮连续学习单元；跨 2 个 voice session；侧边栏记录正确；trace 可 replay。

## 10. 非目标

- 通用 agent 框架、多 Agent、代码执行、后台自主任务。
- 身份画像、OCR、扫描 PDF、月视图/拖拽日历（v1）。
- 原始思维链展示、无限上下文、完美记忆。

## 11. 开放问题

1. 搜索 provider：博查 / Tavily / Serper / 智谱 / 暂无？先用 mock + 评测集，后接真实 provider。
2. `teaching_mode` 当前实现为会话模式 `explain / quiz / interview / review`，只由 mode API 修改；`turns.intent` 记录每回合 route（含 command/plan/chat/check）。`command` 词表：skip / repeat / stop，另支持“换一题/下一题”。
3. 侧边栏的"学习记录"是单独 tab，还是和计划/来源合并？
4. PDF 解析器选型：Day 0 验证中文文本 PDF 的抽取质量；不锁库版本。
5. 具体模型 ID / provider 版本：Day 0 实测后记录，不在文档里硬编码过时信息。
6. quiz 的"掌握度建议"如何呈现：只在反馈里提示，还是给一个可点击的"更新 mastery"按钮？
