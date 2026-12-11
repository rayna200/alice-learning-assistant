# Agent Harness v1 — 实现记录

Date: 2026-12-11  
Status: **IMPLEMENTED baseline — HARNESS_MODE=on（教学/检查/chat）**  
Design: `docs/design/agent-harness-v1.md` + `agent-harness-v1-tool-specs.md`

## 0. 一句话

有界工具循环已经接入 `runTurn`：模型拿到 Workcard，自己选 `search_materials` / `read_section`，程序校验参数/预算/重复 query，工具结果回填上下文，再来一轮；最多 3 次工具 / 3 轮工具决策；到上限用 finalization 收尾。harness 回合非流式，legacy 分支保留。

## 1. 新增/修改文件

| 文件 | 作用 |
|---|---|
| `server/harness/config.mjs` | `HARNESS_MODE`、预算、超时、step kind 分类 |
| `server/harness/workcard.mjs` | 每回合 Workcard（unit/step/context_snapshot/scope/tools/budget/stop rules） |
| `server/harness/tools.mjs` | 统一 registry：2 个 model_visible + 8 个程序绑定；schema 校验、compact result、引用重建、`executeTool` |
| `server/harness/llm.mjs` | 官方 `openai` SDK，MiMo OpenAI-compatible tool calling，thinking 关闭 |
| `server/harness/loop.mjs` | bounded loop、工具执行、超时/失败/重复、finalization、JSON 校验 |
| `server/harness/harness.test.mjs` | read_section、参数校验、成功 loop、预算、超时失败 |
| `server/kb/retrieval.mjs` | 新增 `readSection()`：当前版本/active/ready/非 artifact/未删除校验 |
| `server/agent.mjs` | harness 接入；`HARNESS_MODE` off/dry_run/on；legacy 回退 |
| `server/index.mjs` | health 暴露 harness 配置 |
| `client/src/agent/AgentSidebar.tsx` | health 读 harness mode；harness 回合一走 `/turns` 非流式；trace 显示 Harness |
| `.env.example` | `HARNESS_*` 配置 |
| `package.json` | 新增 `openai` SDK（仅传输/解析） |

## 2. 实际行为

- `HARNESS_MODE=off`：完全走 legacy。
- `HARNESS_MODE=dry_run`：生成 Workcard 并写 `turn_events`，不调用 harness，返回 legacy。
- `HARNESS_MODE=on`：`explain/check/chat` 走 harness；quiz/interview/review/plan/command 保持原流程。
- quiz/review/interview 模式只在显式“开始测验/开始复习/开始模拟面试”时启动评估；闲聊/提问不会被拉进题目。
- 模型可见工具只有 `search_materials`、`read_section`。
- 统一 registry 已登记 8 个程序绑定工具（`model_visible:false`）：`generate_quiz`、`score_quiz_answer`、`record_quiz_attempt`、`advance_question`、`recall_memory`、`remember`、`get_plan`、`propose_plan_change`；agent 不能调用，程序通过同一个 `executeTool` 调用。
- 评分/记录已拆开：`score_quiz_answer` 只打分，`record_quiz_attempt` 写不可变 attempt；评分失败不记录、不推进。
- Workcard 增加 `context_snapshot`：计划、记忆（含薄弱点）、quiz 分数摘要以只读形式注入；agent 可以据此措辞，但不能修改。
- 工具参数由程序校验：非法参数、未注册工具、非本回合 hit 的 section 都返回错误给模型，不执行。
- 重复 query 不执行，返回上次结果 + `DUPLICATE_QUERY`，并消耗一次工具预算。
- 搜索 8s、读节 3s、回合 25s；模型调用 timeout 会按剩余 deadline 收紧。
- 工具失败/超时以 `{ok:false,code,message}` 回到模型；循环不崩。
- 预算/轮次到：一次 finalization 调用（无工具）基于已有结果收尾；报告 `finalization_calls`。
- 最终 JSON `{answer, used_chunk_ids, coverage_ack, refused}`；程序校验 ids、重建 citations。
- `teach/check` 没有检索记录时，程序拒绝直接回答；再给一次机会检索，仍没有则强制“材料没讲”（`NO_RETRIEVAL`）。
- `coverage=zero` 强制“材料没讲”，清空引用。
- `chat` 若包含材料引用词（材料/资料/笔记/课件/章节/那一节/展开/细节/RAG/检索/知识库），程序提升为 `teach`。
- 客户端在 harness `on` 时走 `POST /turns` 非流式；legacy/off 走 `/turns/stream`。

### 2.1 语音输入 v1（push-to-talk）

- 点击「点击说话」开始录音，再点一次结束；最长 60s 自动结束。
- 客户端用 Web Audio 采集 PCM，降采样到 16kHz mono，编码 WAV，`POST /api/asr`。
- 服务端 `server/providers/mimo-asr.mjs` 调 MiMo `mimo-v2.5-asr`（`api-key` + Bearer；wav/mp3，base64 ≤10MB）。
- 识别文本通过 `alice:voice-text` 事件进入 `AgentSidebar.send()`，走现有回合/TTS。
- TTS 播放使用 24kHz AudioContext（与 Breezeblue PCM 一致），首包 350ms、chunk 合并 200ms，减少边界爆音/卡顿；不再自动播重复 preface。
- 静音/过短/纯语气词过滤，避免把“嗯”当成问题。
- 当前是**点击开始/结束**，不是连续 VAD 会话；连续语音仍属于下一步。

## 3. 验证

- `npm test`：**30/30 通过**（新增 8 个 harness 测试）。
- `npm run build`：通过。
- `agent-http-smoke`：通过。
- 实机 MiMo：
  - “什么是 RAG？” → `harness: model_final, 2 rounds, 1 tool, full, citations`（约 12.6s）。
  - “红烧肉怎么做？” → 强制检索，zero，材料没讲，0 引用。
  - “请把 RAG 检索那一节完整讲一下” → search + read_section + remember，full，2 引用。
  - “检查一下：RAG 是先检索再生成，对吗？” → check step，search，full，2 引用。
  - quiz 模式：开始测验、评分、下一题正常，`harness:null`。
- 页面：非流式 harness 回合完成后显示 Harness: v1 · stop_reason · rounds · tools；检索面板/引用正常。

## 4. 环境与入口

```env
HARNESS_MODE=on
HARNESS_MODEL=mimo-v2.6-flash
HARNESS_MAX_TOOL_CALLS=3
HARNESS_MAX_MODEL_ROUNDS=3
HARNESS_SEARCH_TIMEOUT_MS=8000
HARNESS_READ_TIMEOUT_MS=3000
HARNESS_TURN_DEADLINE_MS=25000
HARNESS_MODEL_TIMEOUT_MS=30000
HARNESS_SEARCH_TOP_K=6
HARNESS_READ_MAX_CHARS=4000
```

入口：

- `http://127.0.0.1:8787/`：Fastify 直接服务 `dist/` 的主站（有数字人）；需要先 `npm run build`。
- `http://127.0.0.1:8787/agent`：Agent 调试台（无数字人，不是主站）。
- `http://127.0.0.1:5173/`：Vite dev server（HMR，开发时用）。

## 5. 已知边界

- legacy 关键词路由仍保留；`今天/安排` 等误判仍在（harness 只接管 explain/check/chat）。
- `interview` 模式仍复用 quiz 生成/评分，不是真实面试。
- `search_web` 禁用；无联网。
- ASR 只写 env，未接代码；语音层未接 harness。
- 流式 harness 未做；harness 回合非流式。
- `generate_quiz`/`score`/`record`/`advance` 已进入统一 registry，但仍由程序在固定流程调用，模型不可见。
- 检索 holdout/评测未在 harness 层重跑；下一步按 B 的验收矩阵补 5 题/重复提交/断点恢复/页面行为。
