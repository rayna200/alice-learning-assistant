# Agent Harness v1 — 有界工具循环运行时

Date: 2026-12-11  
Status: **APPROVED — A 工具清单 + B 运行时设计（2026-12-11 确认）**  
Scope: 文本回合的 Agent harness：程序化学习流程、逐回合工单、检索工具选择、有界循环、预算/超时/失败、断点恢复、黑盒验收。

Related:
- `docs/design/agent-harness-v1-tool-inventory.md` — A 前置：动作→工具清单（2026-12-11 已确认）
- `docs/design/current-v3.md` — 冻结的语音/学习 UI 合同（本文不改它）
- `docs/design/agent-runtime-spec-v1.md` — 当前已实现的简化 runtime
- `docs/design/agent-infrastructure-v1.md` — 目标架构 DRAFT
- `docs/design/grounded-quiz-v1.md` / `knowledge-retrieval-v3.md` — 已实现的测验与 RAG
- `docs/handoff/2026-12-10-rag-v3-merge-result.md` — 合并后的代码/数据现状

> **版本规则**：已经发布的 `current-v3.md`、`agent-runtime-spec-v1.md`、`agent-infrastructure-v1.md` 不原地修改。本文批准后，受影响章节标记为 PARTIALLY SUPERSEDED，并新增 OpenSpec change / ADR；本文成为 harness 部分的实现依据。

## 0. 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v0.1 | 2026-12-11 | 初稿。提出程序拥有单元流程、模型只做当前步骤的检索决策；检索工具模型可选、测验/评分/进度程序绑定；有界循环、超时/失败/预算；非流式第一版；三步落地；黑盒验收。 |
| v0.2 | 2026-12-11 | 按 A 确认结果回填：10 个工具（2 可见 + 8 程序绑定）；评分/记录拆开；跳过=记录+推进；完成并入 `advance_question`；记忆/计划程序绑定；面试/联网延期。 |
| v0.3 | 2026-12-11 | B 默认值全收；provider 方案 A（MiMo harness / DeepSeek 评分 / Qwen 离线裁判）；补充 OpenAI-compatible tool calling 澄清与 MiMo ASR env；B 转为 APPROVED。 |

### 0.1 本文取代的旧决策（批准后生效）

| 旧文档 / 决策 | 旧内容 | 本文的新决策 | 为什么 |
|---|---|---|---|
| `current-v3.md` §0.3 | “Agent 编排、tool calling、多 Agent 不在 v3” | **单 Agent 的有界 tool calling 纳入范围**；多 Agent、自由规划、代码执行仍排除 | 现在需要模型在“当前步骤”里决定查不查、换不换说法；这是有界工具调用，不是通用 agent |
| `current-v3.md` §4.1 | 固定链路“材料检索 MUST 在生成之前”，检索是管线固定一步 | **教学/检查回合内，模型可在允许的检索工具中选择**；程序仍保证材料优先、不联网、引用可校验 | 固定一次检索无法处理 partial/zero、追问和换说法；但“材料优先/不联网”仍是硬约束 |
| `current-v3.md` §4.5 | 确定性 intent routing，“不调用 Agent、不调用 tool” | **程序决定当前步骤；模型只在该步骤允许的检索工具内选择**；旧确定性路由保留为 legacy/fallback | 学习流程（单元、题数、评分、恢复）必须是程序；检索措辞适合模型判断 |
| `current-v3.md` §6.1 / `agent-runtime-spec-v1.md` §8 | 文本回合默认 SSE 流式 | **harness 回合第一版非流式**：模型返回完整响应后再执行工具/返回回答；legacy `/turns/stream` 不变 | 先控制循环、预算、失败和恢复；流式等 harness 稳定后再做 |
| `agent-runtime-spec-v1.md` §0、§5、§11、§12.1 | “不是通用 agent 循环；没有通用多步工具循环；工具分支写死”；`budget.max_steps` 只是报告值 | **有界工具循环落地**：最多 3 次工具调用、3 轮模型、硬超时/总预算；仍是固定学习流程，不做自由规划 | 把“查不查/换不换说法/查几次”从 if/else 分支变成模型在工单内的局部决策 |
| `agent-runtime-spec-v1.md` §14 | 加通用工具循环必须先有工具 schema/预算/trace/eval | 本文补齐 **Tool schema + 预算 + trace + 黑盒验收** 后才切换派发 | 保持原来的演进规则，不偷跑 |
| `agent-infrastructure-v1.md` D-003 | agent 路径目标 ~5s，preface/流式安抚 | **harness v1 非流式，回合上限 25s**；D-003 只保留给 legacy/语音路径 | 工具循环的延迟和成本需要先可观测；不把 5s 当未经验证的承诺 |
| `agent-infrastructure-v1.md` D-005 | RAG/联网是 Tool，不是固定管线 | **保留并收窄**：v1 只暴露本地检索工具；`search_web` 继续禁用（ADR-0001） | 方向一致；先不做外部来源 |
| `grounded-quiz-v1.md` §7 | “agent harness 本迭代不改” | **测验流程仍程序绑定，但 harness 层开始改造**；测验的生成/评分/进度不交给模型 | 学习合同不变，只改教学回合的工具决策 |

**不被取代、继续有效的旧约束**（重点）：

- `current-v3.md`：INV-1 Provider 边界、INV-2 状态归属、INV-3 材料诚实、INV-4 评分独立、INV-6 语音/显示分离、INV-7 错误信封、INV-8 本地安全、INV-9 检索校准、INV-10 延迟测量。
- `agent-runtime-spec-v1.md`：INV-R1 每回合 turn/messages、INV-R2 teaching_mode 不被路由覆盖、INV-R3 工具调用必须落库、INV-R6 TurnResult 向后兼容、INV-R7 只绑定 127.0.0.1、INV-R8 工具结果可 JSON 序列化。
- `agent-infrastructure-v1.md`：D-002 薄运行时、D-008 工具可见性、D-009 最小决策集、D-019/D-021 单元层级、D-029 trace、D-030 artifact。
- `grounded-quiz-v1.md`：5 题、5 题型、出题校验、DeepSeek 独立评分、source label/quote、stale 规则。

### 0.2 新决策 ID

| ID | 决策 |
|---|---|
| H-001 | 单元流程、题数、评分、进度、断点恢复由**程序**拥有；模型只做当前步骤的局部决策 |
| H-002 | 模型只决定：查不查、换不换说法、查几次、是否读整节、何时算够 |
| H-003 | 检索工具模型可选；出题/评分/进度/记忆/计划工具程序绑定，模型不可见 |
| H-004 | 循环自己写；官方 OpenAI-compatible SDK 只负责请求/响应/tool_calls 解析 |
| H-005 | 第一版 harness 非流式；工具执行在完整模型响应之后 |
| H-006 | 每回合硬上限：3 次工具调用、3 轮模型、单检索 8s、回合 25s |
| H-007 | 工具失败是**返回给模型的数据**，不是抛异常；循环不因工具失败崩溃 |
| H-008 | 每个 agent 回合先收到一份程序生成的 Workcard（工单），只含当前步骤所需信息 |
| H-009 | “拿到结果”= coverage + 可校验引用 + 可回答性，不是 HTTP 200 |
| H-010 | 模型最终回答必须带 `used_chunk_ids`；程序校验并用 chunk store 重建引用 |
| H-011 | 验收只在 HTTP API 和页面做，不断言内部调用了哪个函数 |
| H-012 | 三步落地：工具做实 → Workcard/上下文定位 → 切换派发；每步可回滚 |

---

## 1. 目标与非目标

### 1.1 目标

给她一份**当前步骤的工单**，让她在工单边界内自己判断：

- 这一步要不要查材料；
- 第一次查得不够，要不要换说法再查；
- 要不要读整节，而不是只看 chunk；
- 什么时候算“拿到了足够的结果”，可以回答；
- 查不到时明确说材料没讲，而不是编。

同时保证：

- 单元流程、5 题、评分、进度、断点恢复仍由程序控制；
- 每回合可复盘：Workcard、模型轮次、工具调用、停止原因、引用；
- 工具失败/超时/预算耗尽不会让整个智能体循环崩掉；
- 第一版不做流式工具调用，不引入 agent 框架。

### 1.2 非目标（v1 不做）

- 自由规划、开放式多步任务、多 Agent、任意代码执行。
- 模型选择出题/评分/记录进度工具。
- 外部联网/网页抓取（ADR-0001 继续延期）。
- harness 回合的 SSE/流式工具调用；语音链路接入 harness。
- 自动 mastery 更新、生产多用户、鉴权/CORS。
- 用 LangChain/LlamaIndex 等框架编排循环。

---

## 2. 为什么这样分工（对应你的第 1 条）

### 2.1 程序拥有单元流程

单元流程是**学习合同**，不是语言任务：

- 学什么：`node_id` + 材料范围 + 目标 20 分钟；
- 几道题：固定 5 道、5 种题型；
- 每题完成：作答 → 独立评分 → attempt 落库 → 下一题；
- 断点恢复：服务重启/页面刷新后回到同一题、同一 attempt，不重复评分。

如果让模型决定“出几题、这题算不算过、要不要下一题”，会引入：

- 不可复现：同一答案两次评分/两套进度；
- 不可恢复：模型不记得当前是第几题、是否已评分；
- 可被绕过：模型可能跳过题、改题数、提前结束；
- 评分不独立：出题/评分/进度混在一个模型上下文里。

所以这些状态转换必须是程序里的一张状态机，模型不参与。

### 2.2 模型只做“当前这一步”的局部决策

模型擅长的不是记账，而是：

- 把用户问题改写成更好的检索 query；
- 判断 partial 结果是否已经覆盖用户的主要求；
- 判断是否需要换同义词/缩小范围/读整节；
- 判断 zero 是“真没有”还是“问法不对”。

这些决策不需要它知道整个单元进度，只需要一份当前步骤的 Workcard。  
所以我们把“全局流程”给程序，把“当前步骤的检索策略”给模型。

### 2.3 决策权表

| 决策 | 程序 | 模型 |
|---|---|---|
| 学哪个节点、几分钟、几道题 | ✅ | ❌ |
| 当前是教学/检查/测验/复习/计划 | ✅ | ❌ |
| 出题、校验、评分、写 attempt | ✅ | ❌ |
| 下一题/完成/暂停/恢复 | ✅ | ❌ |
| 这一步要不要查材料 | 提供 allowed_tools + policy | ✅ 在工单内决定 |
| 换不换说法再查 | 预算/去重/上限 | ✅ 决定具体 query |
| 查几次、是否读整节 | 硬上限 | ✅ 在上限内决定 |
| 什么时候算够 | 给出 sufficiency 规则 | ✅ 判断并停止 |
| 最终引用 | 校验 `used_chunk_ids` 并重建 | 提供 used ids |

---

## 3. 单元流程（程序状态机）

### 3.1 状态

```
unit_created
  → topic_confirmed
      → teaching_step*         （explain / check / chat，可多次）
      → quiz_ready
          → question_active     （第 1..5 题）
              → scoring
                  → feedback
                      → question_active（下一题）| unit_completed
      → paused → resume
      → unit_completed
```

- `teaching_step` 是 harness 回合；模型可选检索工具。
- `question_active → scoring → feedback` 是程序流程；模型不选工具。
- `paused/resume` 只恢复状态，不重新生成题、不重复评分。

### 3.2 每一步程序做什么

| 步骤 | 程序 | 模型 |
|---|---|---|
| `unit_created` | 建 unit、node、target_minutes、teaching_mode | — |
| `topic_confirmed` | 确认材料范围/节点；写 checkpoint | — |
| `teaching_step` | 生成 Workcard；运行 harness；校验回答/引用；落 message/trace | 决定检索与最终回答 |
| `quiz_ready` | 调 `generate_quiz`（MiMo）→ 校验/修复/建会话，持久化 5 题 | 只生成题面/答案键（由程序调用） |
| `question_active` | 写 `active_question_json`；只下发 public question | — |
| `scoring` | 调 `score_quiz_answer`（DeepSeek）→ `record_quiz_attempt`；同一事务推进 `advance_question` | — |
| `feedback` | 组装反馈、来源引文；低分时程序发起补讲检索、计划提议、记忆 | — |
| `unit_completed` | 最后一题 `advance_question` 返回 completed；写 unit 小结/薄弱点 | — |

### 3.3 断点恢复

**恢复依据**（全部已在现有表里）：

- `learning_units.node_id / teaching_mode / target_minutes / active_question_json`
- `quiz_sessions.current_index / status / question_count`
- `quiz_attempts.question_id`（唯一约束，天然幂等）
- `turns / messages / tool_calls / turn_events`

**每次 turn 开始 / `GET state` 时执行 `reconcile_checkpoint()`**：

1. 若 `active_question` 存在，且该题已有 attempt：
   - 若 session `current_index` 还没推进 → 原子推进一次；
   - 清空 active question，返回下一题/完成。
2. 若 `active_question` 存在，但 source chunk 已不存在 → 标 session stale，清 active question，提示重新出题。
3. 若 session `current_index` 指向的题已有 attempt（上次崩溃在评分后）→ 跳过该题，推进到下一题。
4. 若没有 active question 且 session 还有未答题 → 重新设置 active question。
5. 什么都不做时，不写任何状态。

**事务要求**：评分写 attempt + 推进 `current_index` + 更新 `active_question_json` 必须在同一个 SQLite 事务里提交；失败整体回滚。这样“评分后、推进前”没有半状态窗口。

### 3.4 重复提交

| 场景 | 行为 |
|---|---|
| 同一题、同一答案第二次提交 | `200` + `already_scored: true` + 原 attempt；不调用评分模型 |
| 同一题、不同答案第二次提交 | `409 ALREADY_SCORED` + 原 attempt；不覆盖 |
| 双击/网络重试 | 客户端按 idempotent 处理，只展示一次结果 |
| 页面刷新后再次提交 | 走同一 attempt 查询；不新增 attempt |

**为什么**：评分是不可变记录；重复提交不能产生第二次评分，也不能因为网络重试把进度推进两次。

### 3.5 断点恢复验收场景

- 题目显示中杀服务 → 重启 → 同一题、无 attempt。
- 评分请求成功后杀服务 → 重启 → 该题已评分、进度只前进一步。
- 页面刷新 → 同一题/同一反馈；不重复提交。
- 已评分题再次提交 → 200/409 按上表；attempt 数不变。

---

## 4. Workcard（每个 agent 回合看什么）

### 4.1 原则

Workcard 是程序生成的、只描述**当前步骤**的 JSON。模型不看数据库、不看整个单元历史、不看 answer key；只看：

- 当前目标；
- 用户问题/用户刚才的回答；
- 最近必要对话；
- 允许的工具与预算；
- 停止/引用规则；
- 输出 schema。

### 4.2 示例

```json
{
  "workcard_version": "1",
  "unit": {
    "id": "u_...",
    "node_id": "context-and-rag",
    "mode": "explain",
    "target_minutes": 20
  },
  "step": {
    "kind": "teach",
    "goal": "answer_user_question",
    "question": "RAG 的商业模式是什么？",
    "question_no": null
  },
  "scope": {
    "node_scope": "context-and-rag",
    "collection_ids": [],
    "material_ids": [],
    "prefer_material": true,
    "allow_web": false
  },
  "allowed_tools": ["search_materials", "read_section"],
  "budget": {
    "max_tool_calls": 3,
    "max_model_rounds": 3,
    "search_timeout_ms": 8000,
    "read_timeout_ms": 3000,
    "turn_deadline_ms": 25000,
    "max_rephrase": 2
  },
  "stop_rules": [
    "full + >=1 valid citation -> sufficient",
    "partial + main ask covered -> sufficient with declared gap",
    "zero after 2 distinct queries -> no-material answer",
    "duplicate query -> must rephrase or stop",
    "budget/deadline -> finalize with best available"
  ],
  "output_schema": {
    "answer": "string",
    "used_chunk_ids": ["chk_..."],
    "coverage_ack": "full|partial|zero",
    "refused": false
  }
}
```

### 4.3 每类步骤看什么

| step.kind | 模型看到 | 允许工具 | 备注 |
|---|---|---|---|
| `teach` | 用户问题、最近 2-6 轮、材料范围、检索预算 | `search_materials`、`read_section` | 主 harness 场景 |
| `check` | 用户的复述/解释、材料范围、检索预算 | `search_materials`、`read_section` | 用材料对照，指出漏点；不做评分 |
| `chat` | 用户输入、最近对话 | 无 | 不检索；需要知识时程序应把 step 定为 teach/check |
| `quiz_question` | public question + source_label（不显示 quote） | 无 | 程序生成/下发，不跑 harness |
| `quiz_score` | — | 无 | DeepSeek 评分，程序内部 |
| `quiz_feedback` | — | 无 | 程序组装；补讲检索由程序发起 |
| `plan` / `review` | 程序注入计划/记忆摘要 | 无 | 不跑 harness |

**注意**：`check` 不再“检索了但不用”。它的目标是用材料对照用户复述；如果材料没覆盖，也要明确说没讲。`check` 已确认纳入 v1 harness（§12.2）。

**chat 的升级规则**：如果路由落到 `chat`，但输入包含材料引用词（材料/资料/笔记/课件/章节/那一节/展开/细节/RAG/检索/知识库），程序把 step.kind 提升为 `teach`，允许检索；纯闲聊仍是 `chat`，不检索。

### 4.4 Workcard 的记录

- 每回合写 `turn_events(type='workcard', payload=...)`；只在开发/诊断接口暴露。
- 不把 Workcard 全文塞进用户可见消息。
- Workcard 版本号进 `workcard_version`，便于回放。

---

## 5. 工具分工（对应你的第 2 条）

### 5.1 原则

**只把“检索类、只读、可反复试”的工具交给模型。**  
有副作用、会改变学习状态、必须可复现/可审计的工具，全部程序绑定，模型不可见。

### 5.2 工具表

> 以 `agent-harness-v1-tool-inventory.md`（A，2026-12-11 确认）为唯一工具清单。  
> 模型可见 2 个；程序绑定 8 个；跳过题=记录 skipped + 推进；完成单元合并进 `advance_question`。

| 工具 | 归属 | 模型可见 | 输入 | 输出 | 超时 | 副作用 |
|---|---|---|---|---|---|---|
| `search_materials` | 检索 | ✅ | `query`, `node_id?`, `top_k?` | RAG `{coverage,hits,sections,citations,warnings,meta}` | 8s | 无 |
| `read_section` | 检索 | ✅ | `section_id`, `max_chars?` | section 全文 + heading + page | 3s | 无 |
| `generate_quiz` | 考评 | ❌ | `unit_id`, `node_id`, `material_id?` | 5 题 session（已校验） | 60s | 写 quiz_sessions/questions |
| `score_quiz_answer` | 考评 | ❌ | `question_id`, `answer` | score/band/missing/feedback | 8s | 无（不写 attempt） |
| `record_quiz_attempt` | 进度 | ❌ | `question_id`, `answer`, `score`, `band`, ... | 不可变 attempt | 100ms | 写 quiz_attempts |
| `advance_question` | 进度 | ❌ | `session_id` | next / completed + summary | 100ms | 写 current_index/status/summary |
| `recall_memory` | 记忆 | ❌ | scope/id | summary | 100ms | 读 DB |
| `remember` | 记忆 | ❌ | note/weak_points | memory id | 100ms | 写 DB |
| `get_plan` | 计划 | ❌ | range | plan items | 100ms | 读 DB |
| `propose_plan_change` | 计划 | ❌ | change | pending request | 100ms | 写 plan_change_requests |

**不进 harness 的工具**：`search_web`（ADR-0001 延期）、fixture `start_quiz` / `start_interview`、关键词 `score_answer`、管理面 upload/reingest/delete/restore/setRole、retrieval preview、TTS、judge。

**统一 registry（2026-12-11 实现）**：10 个工具都登记在 `server/harness/tools.mjs`；`model_tools()` 只暴露 `model_visible:true` 的 2 个检索工具；8 个程序绑定工具由程序通过同一个 `executeTool` 调用，模型不可见。

### 5.3 明确边界（不和稀泥）

- 模型**不能**调用 `generate_quiz`、`score_quiz_answer`、`record_quiz_attempt`、`advance_question`、`remember`、`propose_plan_change`、`get_plan`、`recall_memory`。
- 模型**不能**决定“出几题、这题几分、是否下一题、是否完成单元”。
- 程序**不**在教学步骤替模型选检索 query；它只提供 scope/policy/budget。
- 程序可以在测验反馈/补讲步骤调用同一个检索服务，但那是**程序发起**的确定性补讲，不暴露成模型工具，也不改变“模型只选检索工具”的边界。
- `read_section` 只允许读本次检索 hit 指向的 section；不允许任意 `material_id` 扫库。
- **跳过题不是工具**：程序调用 `record_quiz_attempt`（band=skipped）+ `advance_question`。
- **完成单元不是独立工具**：最后一题 `advance_question` 返回 `completed` 并写本组小结。
- 所有工具参数由程序校验；模型生成的参数不合法 → `INVALID_ARGS`，不执行。

### 5.4 工具注册表

每个工具登记：

```json
{
  "name": "search_materials",
  "version": "1",
  "model_visible": true,
  "side_effect": "none",
  "timeout_ms": 8000,
  "parameters": { "type": "object", "properties": {}, "required": [] },
  "result_max_chars": 12000
}
```

注册表是唯一工具来源；模型请求不在表内的工具 → `TOOL_NOT_ALLOWED`。

---

## 6. 循环、预算、超时、失败（对应你的第 3、4 条）

### 6.1 循环骨架

```
program.buildWorkcard()
  → messages = system + workcard + recent turns + user turn
  → for round in 1..max_model_rounds:
       response = llm.chat({ messages, tools: allowedTools, stream: false })
       if response.tool_calls:
          for call in response.tool_calls (串行):
             validate tool/args/budget/duplicate
             execute with AbortController timeout
             persist tool_calls + turn_events
             messages.push(tool_result)
          continue
       return validateFinal(response.content)
  → finalize("budget_exhausted")
```

- **串行执行**：v1 一次只执行一个工具，保证 trace/预算/恢复简单；不并行。
- **完整响应后执行**：不开流式 tool_calls；模型这一轮说完，程序再执行。
- **每轮模型响应只做一件事**：要么给最终回答，要么给工具调用；混合时以 tool_calls 为准，忽略/拒收同时出现的最终文本。

### 6.2 硬上限（H-006）

| 限制 | 默认值 | 作用 |
|---|---:|---|
| 每回合工具调用 | 3 次 | 防止反复查；只算模型可见检索工具 |
| 每回合工具决策轮次 | 3 轮 | 初始 + 2 次工具结果回填 |
| 收尾/修复调用 | 最多 2 次 | finalization + JSON/引用修复；不计入 3 次工具预算，单独计数 |
| `search_materials` 超时 | 8s | RAG 约 2-3s，留余量 |
| `read_section` 超时 | 3s | 单节读取 |
| 回合总 deadline | 25s | 包含模型 + 工具 |
| 同一 query 重查 | 禁止 | 重复 query 不执行，返回上次结果 + `DUPLICATE_QUERY` |
| 换说法次数 | 2 次 | 第 3 次仍 zero → 诚实说没讲 |

可配置，但**不能由模型改**。

### 6.3 工具失败是数据，不是异常

工具执行结果统一为：

```json
{ "ok": false, "code": "TOOL_TIMEOUT", "message": "search_materials exceeded 8000ms", "retryable": true }
```

- 工具错误**不抛到** `runTurn` 外层；循环把错误作为 tool message 还给模型。
- 模型可以：换 query 重试（预算内）、改用 `read_section`、或基于已有结果回答。
- `retryable=false`（如 DB 损坏、非法 section）→ 不建议重试；模型应停止并说明。
- 连续两次同一工具失败 / 预算耗尽 → 程序强制 finalize，使用已有材料或明确说没查到。
- 模型 provider 失败 → 走现有 provider fallback；全部失败 → legacy mock/程序兜底，写 `HARNESS_FALLBACK`，turn 仍持久化。
- **任何工具失败都不允许让整个回合 500 或让循环卡死。**

### 6.4 停止原因

`TurnResult.harness.stop_reason` 枚举：

- `model_final`：模型给出最终回答；
- `no_tool_call`：模型直接回答；
- `budget_exhausted`：工具/轮次用完；
- `deadline_exceeded`：总时限到；
- `duplicate_query`：模型重复同一 query；
- `tool_unavailable`：工具/索引不可用；
- `model_error`：模型 provider 失败；
- `program_fallback`：程序兜底。

### 6.5 循环实现约束（H-004）

- 用官方 OpenAI-compatible SDK（建议 `openai` npm 包）负责：HTTP 请求、`tools` 参数、`tool_calls` 解析、错误类型。
- 循环、预算、去重、校验、持久化、停止条件全部在 `server/harness/*` 自己写。
- 不引入 LangChain / LlamaIndex / AutoGen / CrewAI 等编排框架。
- 工具参数 schema 用 JSON Schema + 手写校验（或轻量 validator），不把框架的 agent 抽象带进来。
- **“OpenAI tool calling”是协议，不是 OpenAI 模型**：请求用 `tools: [{type:'function', function:{name, description, parameters}}]`，响应读 `message.tool_calls[]`；`openai` npm 包只是说这个协议的客户端，`baseURL` 指向 MiMo / DeepSeek / 其他兼容厂商。
- MiMo 支持 OpenAI-compatible `tools`（官方文档：https://mimo.mi.com/docs/en-US/api/chat/openai-api ）；注意 thinking 模式会返回 `reasoning_content`，多轮 tool call 必须原样保留，否则可能 400。v1 建议 `thinking: disabled`，或显式保存并回传 `reasoning_content`。
- 第一版只对**支持 OpenAI-compatible function calling 的 provider**启用 harness；不支持的原路径继续 legacy，不做 JSON-mode 假工具调用。

### 6.6 Provider 分工（方案 A，2026-12-11 确认）

| 角色 | Provider / 模型 | 用途 | 备注 |
|---|---|---|---|
| Harness / 教学 | MiMo `mimo-v2.6-flash` | tool loop、explain/chat | OpenAI-compatible tools；thinking 关闭；`openai` SDK baseURL 指向 `MIMO_BASE_URL` |
| 出题 | MiMo `mimo-v2.6-pro` | `generate_quiz` | 程序绑定，不在 harness tool list |
| 测验评分 | DeepSeek `deepseek-flash` | `score_quiz_answer` | **独立评分**；不做 harness |
| 离线裁判 | Qwen `qwen3.8-max`（`JUDGE_*`） | quiz 质量 / 评分一致性验收脚本 | **不在 runtime**；不是 live scorer；本地 fallback `qwen2.5:3b` |
| ASR（后续） | MiMo `mimo-v2.5-asr` | 语音输入转文本 | env 已准备；**尚未接入代码**；不属于 harness v1 |
| Embedding | Ollama `bge-m3` | RAG dense | 现有 |
| Rerank | ONNX BGE reranker | RAG 重排 | 现有 |
| TTS | Breezeblue | 语音输出 | 现有 |

**为什么评分不能用 DeepSeek 同时做 harness**：DeepSeek 是当前 live scorer；如果它也做教学/工具循环，评分就不独立（INV-4）。方案 A 保持 MiMo 教学 + DeepSeek 评分 + Qwen 离线裁判。

**ASR 说明**：`MIMO_ASR_ENDPOINT=https://api.xiaomimimo.com/v1/chat/completions`、`MIMO_ASR_MODEL=mimo-v2.5-asr`、`MIMO_ASR_LANGUAGE=auto|zh|en`；支持 wav/mp3，base64 ≤10MB。当前只写 env，不写 ASR 代码；语音层接入时再实现。

---

## 7. 检索决策与“什么时候算拿到结果”（对应你的目标）

### 7.1 决策表

| 观察 | 模型应做什么 | 程序约束 |
|---|---|---|
| 第一次 search：`full` + ≥1 有效引用 | 停止，回答 | 引用校验 |
| 第一次 search：`partial`，主要求已覆盖 | 停止，回答并声明缺口 | coverage_ack=partial |
| 第一次 search：`partial`，主要求未覆盖 | 换说法/缩小范围再查 | 最多 2 次换说法 |
| 第一次 search：`zero` | 换同义词/更具体问法再查一次 | 最多 2 次 |
| 第二次仍 `zero` | 停止，明确“材料里没讲” | 不联网、不编 |
| hit 片段被截断/需要上下文 | `read_section` | 只允许本次 hit 的 section，最多 1 次 |
| 同一 query 重复 | 禁止；必须换说法或停止 | `DUPLICATE_QUERY` |
| 预算/时限到 | 用已有结果回答或说明没查到 | 程序强制 finalize |

### 7.2 Sufficiency（H-009）

“拿到结果”不是工具返回 200，而是：

- `full`：coverage=full + 至少 1 个可校验引用 + top score ≥ 校准 full 阈值；
- `partial`：coverage=partial + 用户主要求的检索词/语义已命中；回答必须声明“其余材料没展开”；
- `zero`：没有可用材料；必须明确说没讲，0 引用；
- `read_section` 只解决“片段不够”，不能把 zero 变成 full。

程序把最近一次/合并后的 `retrieval_sufficiency` 写进 Workcard 的 tool result，模型据此决定停不停。

### 7.3 最终回答校验（H-010）

模型输出：

```json
{
  "answer": "...",
  "used_chunk_ids": ["chk_a", "chk_b"],
  "coverage_ack": "full|partial|zero",
  "refused": false
}
```

程序校验：

1. `used_chunk_ids` 必须来自本回合工具返回的 hits/sections；
2. 用 chunk store 重建 citations（quote 从原文截取，不由模型提供）；
3. `coverage_ack` 必须与程序计算的 coverage 一致；不一致 → 一次修复请求；
4. 修复后仍不一致 → 程序按实际 coverage 兜底并写 warning；
5. `zero` 时不允许任何材料性陈述；程序强制“材料里没讲”模板；
6. 回答正文不得含 chunk id / URL / 内部字段。

**为什么**：模型可以决定“够了”，但不能伪造来源；引用由程序从真实 chunk 生成。

---

## 8. 程序绑定的测验流程（复习你的第 1、2 条）

这部分基本已实现，新 harness 只加约束，不改学习合同。

| 阶段 | 谁做 | 关键点 |
|---|---|---|
| 确认学什么 | 程序 | node、材料范围、target 20 分钟 |
| 5 题生成 | 程序调 `generate_quiz`（MiMo） | 5 类型、校验/修复、source_chunk_ids、answer_key/rubric |
| 题目下发 | 程序 | 只发 public；source_label 可见，quote 不可见 |
| 作答 | 程序 | active_question；重复提交幂等；跳过=记录 skipped + 推进 |
| 评分 | 程序调 `score_quiz_answer`（DeepSeek） | 独立评分；8s；不回退 MiMo |
| 记录 | 程序调 `record_quiz_attempt` | 不可变 attempt；与评分分开 |
| 反馈/下一题 | 程序 | 分数、missing、来源引文；`advance_question` 推下一题；低分补讲 + 计划提议 + 记忆 |
| 完成 | 程序 | 最后一题 `advance_question` 返回 completed；写 summary/checkpoint |
| 恢复 | 程序 | `reconcile_checkpoint()`；stale 检测 |

**模型在这些步骤里不选工具、不决定题数/分数/进度。**  
唯一由模型生成的是题面/答案键（程序调用）和可选的讲解文本；评分反馈由 DeepSeek 返回，程序组装。

---

## 9. API、派发与非流式第一版（对应你的第 4、5 条）

### 9.1 回合入口

- 继续用 `POST /api/units/:id/turns`。
- harness 回合第一版**非流式**：完整模型响应 → 执行工具 → 最终 `TurnResult`。
- `POST /api/units/:id/turns/stream` 只服务 legacy 非 harness 回合；harness 回合不得走 SSE。
- `TurnResult` 新增可选字段：

```json
{
  "harness": {
    "engine": "v1",
    "stop_reason": "model_final",
    "rounds": 2,
    "tool_calls": 2,
    "finalization_calls": 0,
    "retrieval_sufficiency": "full",
    "fallback": null
  }
}
```

- 工具细节仍写 `trace.steps` / `tool_calls`；`harness` 只给摘要，避免把大结果塞进响应。

### 9.2 派发开关

| 模式 | 行为 |
|---|---|
| `HARNESS_MODE=off` | 全部走现有 legacy 分支；默认 |
| `HARNESS_MODE=dry_run` | 生成 Workcard、记录上下文，不调用 harness 模型；返回 legacy 结果 |
| `HARNESS_MODE=on` | `teach/check/chat` 走 harness；quiz/plan/review 仍程序流程；legacy 作为 fallback |

### 9.3 三步落地

**Step 1 — 工具做实**

- 工具注册表、JSON schema、参数校验、超时、错误码、紧凑结果、引用重建。
- `search_materials` 复用 RAG v3；`read_section` 新增。
- 不改变任何回合行为（`HARNESS_MODE=off`）。
- 出口：工具契约测试、超时/失败测试、引用校验测试通过。

**Step 2 — Workcard 与上下文定位**

- 每个教学/检查/chat 回合生成 Workcard；记录 `turn_events`。
- `dry_run` 下返回 legacy 结果，只验证“每个回合看到什么”。
- 覆盖 explain/check/chat/quiz/plan/review 的代表性回合。
- 出口：20 条样本 Workcard 正确（问题、scope、工具、预算、停止规则）；无行为变化。

**Step 3 — 切换派发**

- `HARNESS_MODE=on`；教学/检查/chat 走 harness；非流式。
- 客户端：harness 回合用 `/turns`，显示“正在查/正在想”状态，完整回答到达后渲染/朗读。
- 保留 `off` 回滚；legacy 分支不删除。
- 出口：§10 黑盒验收全过。

---

## 10. 黑盒验收（对应你的第 6 条）

**规则**：验收只通过 HTTP API 和浏览器页面；不 import 服务端模块，不 mock/断言内部函数调用。  
允许观察：HTTP 状态码/JSON、页面可见文本、页面状态、DB 迁移后的可见行为（通过 API）。

### 10.1 5 道题

**API**

1. 创建 conversation → unit（quiz 模式）；
2. `POST /turns` 触发开始；
3. 依次提交 5 个答案；
4. 断言：第 1-5 题序号正确；每题返回 score/band/feedback；第 5 题后 `agent.action=complete`；`quiz_attempts` 通过 API 查询/响应计数为 5。

**页面**

- 模式切到测验 → 显示第 1/5 题与来源标签；
- 答完一题显示分数、反馈、下一题；
- 第 5 题后显示完成；刷新页面不重复出题。

### 10.2 重复提交

- 同一答案提交两次：第二次 `already_scored:true` 或 `409`；分数/attempt 不变；页面不出现两个分数。
- 不同答案提交：`409 ALREADY_SCORED`；原 attempt 不变。
- 双击“提交”：只产生一次评分/一次进度推进。

### 10.3 断点恢复

- 题目显示中杀服务 → 重启 → 同一题、无 attempt。
- 评分后杀服务 → 重启 → 该题已评分、进度只前进一步；不重复评分。
- 页面刷新 → 同一题/同一反馈；不重复提交。
- stale 材料：重入库后旧题 → 明确提示重新出题，不继续评分。

### 10.4 页面行为

- 知识库显示 186 个可检索文档（artifact 不显示）；管理/重试/删除可见。
- 教学问答：full 显示引用；partial 显示缺口 + 引用；zero 显示“材料没讲”、无引用。
- 检索诊断面板显示 coverage/候选/rerank/时长。
- 流式 legacy 回合仍正常；harness 回合不出现半截回答/半截工具调用。
- 刷新后 transcript/citations 恢复。

### 10.5 Harness 循环

- 问一个材料内问题：响应 `harness.tool_calls ≤ 3`、`stop_reason=model_final`、有引用。
- 问 material_out：`coverage=zero`、`citations=0`、明确说没讲。
- 问 partial：`coverage=partial`、有缺口声明、引用可校验。
- 工具失败（停 Ollama/指向死端口）：回合不 500；返回 `RETRIEVAL_DEGRADED` 或 lexical 兜底，页面可用。
- 预算：连续诱导换说法，`harness.tool_calls` 不超过 3，最终有回答/明确说明。

### 10.6 不做的事

- 不测试“内部是否调用了 `scoreQuizQuestion`”。
- 不用 mock 替换 `callTool` 再断言调用次数。
- 不以日志/函数名作为验收证据；以 API 响应、页面行为、持久化后的可见状态为准。

---

## 11. 失败分类与用户可见性

| 代码 | 触发 | 模型看到 | 用户看到 |
|---|---|---|---|
| `TOOL_TIMEOUT` | 工具超时 | 可重试错误 | 一般无感；最终回答带 warning |
| `TOOL_ERROR` | 工具内部错误 | 可重试/不可重试 | 回答带“检索不完整” |
| `INVALID_ARGS` | 参数不合法 | 错误 + schema 提示 | 一般无感 |
| `TOOL_NOT_ALLOWED` | 模型调用未注册工具 | 拒绝 | 无 |
| `DUPLICATE_QUERY` | 同 query 重查 | 上次结果 + 提示换说法 | 无 |
| `BUDGET_EXHAUSTED` | 工具/轮次上限 | 停止指令 | 回答可能带“只查到一部分” |
| `DEADLINE_EXCEEDED` | 25s 到 | 停止指令 | 回答带 warning |
| `MODEL_ERROR` | provider 失败 | fallback | 回答仍返回 |
| `ALREADY_SCORED` | 重复评分 | — | 显示原分数 |
| `QUIZ_STALE` | source chunk 消失 | — | 提示重新出题 |
| `HARNESS_FALLBACK` | harness 失败回 legacy | — | 正常回答，trace 标记 |

**原则**：工具/模型的可恢复失败不改变学习流程；只有程序状态错误（unit/session 不存在、DB 损坏）才返回不可恢复错误，并且已发生的 turn 仍持久化。

---

## 12. 评审状态

### 12.1 A 已确认（2026-12-11）

- 10 个工具：2 个模型可见检索 + 8 个程序绑定。
- `read_section` 进 v1。
- 评分与记录拆开。
- 跳过题=记录 skipped + 推进，不单独成工具。
- 完成单元合并进 `advance_question`。
- 记忆/计划程序绑定，模型只看 Workcard 摘要。
- `list_materials` / 材料树这次不做。
- 真实面试出题/评分这次不做（下一版独立考评合同）。
- 联网/抓网页继续不做（ADR-0001 延期）。

### 12.2 B 默认值（2026-12-11 已确认）

| 决策 | 结果 |
|---|---|
| 上限：3 次工具 / 3 轮模型 / search 8s / read 3s / 25s 总时限 | ✅ 全收 |
| 重复提交：同答案 `200 already_scored`，不同答案 `409` | ✅ 全收 |
| 非流式范围：teach/check/chat harness 非流式，legacy SSE 保留 | ✅ 全收 |
| Provider：方案 A — MiMo harness / DeepSeek 评分 / Qwen 离线裁判 | ✅ 确认 |
| `check` 步骤纳入 v1 harness | ✅ 全收 |
| Workcard：`turn_events` 全文 + `TurnResult.harness` 摘要 | ✅ 全收 |
| checkpoint：复用现有表，不加新表；评分+推进原子事务 | ✅ 全收 |
| 引用修复：非法 `used_chunk_ids` 修复一次，仍非法由程序挂最近引用 + warning | ✅ 全收 |

**OpenAI-compatible 说明**：这里的 “OpenAI tool calling” 指协议形状，不是 OpenAI 模型；`openai` SDK 只作为客户端，baseURL 指向 MiMo。DeepSeek 虽然也支持 tool calling，但按方案 A 保留为独立评分模型，不进入 harness。

---

## 13. 风险

- **非流式 UX**：25s 内没有增量输出；需要“正在查/正在想”状态和完整回答后的 TTS；如果体验不可接受，再开流式。
- **模型过度检索**：3 次上限 + duplicate query 拦截 + sufficiency 规则；用 trace 统计。
- **模型该查不查**：Workcard 明确“material question → search”；评测“不必要检索率/漏检率”。
- **引用伪造**：`used_chunk_ids` 校验 + 程序重建 quote；模型不能提供 quote。
- **MiMo thinking/tool 多轮**：`reasoning_content` 必须保留或关闭 thinking；实现前先做 provider smoke。
- **事务边界**：评分 + 推进必须原子；否则断点恢复会出现重复/跳题。
- **双路径并存**：legacy 和 harness 同时存在直到切换完成；用 `HARNESS_MODE` 和 trace 明确当前引擎，避免“两套行为”混淆。
- **语音层**：harness 只接文本；语音 WS 仍走 legacy，等 harness 稳定后再接。

---

## 14. 结论

- **程序**负责学习合同：单元、5 题、评分、进度、恢复。
- **模型**负责当前步骤的检索判断：查不查、换不换说法、查几次、是否读整节、何时算够。
- **工具**分工明确：检索可选；出题/评分/进度/记忆/计划程序绑定。
- **循环**自己写：官方 SDK 只做请求/解析；预算、超时、失败、去重、持久化、停止条件都是我们的代码。
- **第一版非流式**：模型说完再执行工具；流式等 harness 稳定后做。
- **验收**只看 API 和页面：5 题、重复提交、断点恢复、页面行为。
