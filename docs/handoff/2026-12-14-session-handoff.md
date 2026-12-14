# Handoff — 爱丽丝数字人项目（2026-12-14）

> 本会话代码已提交到本地分支 `feat/digital-human-session-2026-12-14`（未 push）；新会话可直接在该分支继续。
>
> 给下一个会话：这是一个本地单用户的中文 AI 学习搭子 + 3D VRM 数字人项目。
> 后端 Fastify + SQLite，前端 React + Vite + Three.js/VRM。上一轮已把回答策略、harness 稳定性、SSE 流式、VRM 表情/动作、文字语音同步、侧栏本轮摘要、材料管理页做完。
> 接下来建议优先做：① 按目标生成学习计划 ② 深度/快速出题双模式 + 考点清单 ③ 联网搜索（需用户先开通 MiMo Web Search 插件）。

## 1. 本轮已完成

### 1.1 回答策略（`server/general.mjs`, `server/persona.mjs`, `server/mock-llm.mjs`, `server/agent.mjs`）
- 路由区分 material / general / chat；通识问题不再强制 RAG。
- 材料 zero 覆盖时自动用通用知识回答并标注“材料里没讲，我用通用知识说：”；严格材料模式只说明模式，不出现“这份资料里没讲…我也不想编”。
- 三档语气 familiar / normal / serious，存 `learner_profile.preferences_json`，`GET/PATCH /api/settings`。
- 侧栏“爱丽丝设置”（三档 + 严格材料开关）。
- 收紧计划关键词：`今天` / `本周` 不再单独触发 plan。

### 1.2 Harness（`server/harness/loop.mjs`, `server/harness/llm.mjs`, `server/agent.mjs`）
- 程序先检索一次（`programSearch`），把 top hits 放进材料上下文，模型只出一次 JSON；不再让模型跑 2–4 轮工具循环。
- 引用支持 `used_hit_indexes` 或 `used_chunk_ids`；`response_format: json_object`；JSON 失败修复一次，仍失败走 `composeMock` 兜底。
- Probe 结果（20 个真实材料问题，DB 副本，`RERANK_ENABLED=false`）：
  - blind-box 失败 **0/20 = 0%**
  - `INVALID_USED_CHUNK_IDS` 0，`CITATIONS_FALLBACK` 0
  - p50 **5.1s**，p95 **8.3s**；全部 1 轮模型、1 次工具调用
  - 仅 2 次 `COVERAGE_ACK_MISMATCH` 警告
- 生产 reranker 开启时预计多 0.5–1s；未重跑带 reranker 的 probe。

### 1.3 SSE 交付 + 幂等（`client/src/agent/AgentSidebar.tsx`, `server/index.mjs`, `server/db.mjs`）
- 删除客户端 `harnessMode` 开关，统一走 `/api/units/:id/turns/stream`。
- 进度事件：正在检索材料 / 检索完成 / 整理答案 / 出题 / 评分 / 准备下一题 等。
- 最终答案按句/标点切分 `delta`；`done` 仍带完整 `TurnResult`。
- `Idempotency-Key`：前端每次 send 生成；后端 `idempotency_keys` 表，重复请求重放 `start/delta/done`，不重跑、不重复记分。实测重放 3–6ms。
- 断流：`alice:speak-reset` + 清空文字/TTS，再用同一 key `fallbackFullTurn` 重跑；SSE 续传未做（已知 TODO）。

### 1.4 TurnPlan + VRM 3D 数字人（`server/turn-plan.mjs`, `client/src/avatar/AliceViewer.tsx`, `AgentSidebar.tsx`）
- `turn_plan` 字段：`{version,text,speech,affect,expression,motion,citations}`。
- 后端按 quiz band 生成：
  - full → affect happy，expression `{happy:0.65, relaxed:0.2}`，motion nod
  - half / off_topic / skipped → affect thinking，expression `{surprised:0.55, sad:0.12, relaxed:0.1}`，motion tilt_head
  - 其它 → 按 phase affect，motion null
- 前端 `AliceViewer`：
  - `alice:presence`：thinking / idle / happy / wrong
  - `alice:turn-plan`：应用 expression + motion
  - `alice:sentence-start`：某句第一块音频调度时派发
  - 保持呼吸/眨眼/口型/眼球跟随；答完 2.6s 回 idle。
- `public/vrm-test.html`：独立 VRM 测试页（开心点头 / 思考歪头 / 恢复待机），浏览器实测通过。

### 1.5 文字/语音同步（前端方案 3）
- 文字不再在 `done` 时整段出现；收到 `alice:sentence-start` 时按句显示对应 `result.answer` 前缀；`alice:speech-end` / `alice:speak-reset` 补全全文。
- 实测：800ms 只显示 preface；6s 出现第一句；15s 全段完整；语音先起，文字跟随。
- 仅前端改动，无后端协议变化。

### 1.6 侧栏重构（`client/src/agent/AgentSidebar.tsx`, `client/src/styles.css`）
- 右栏默认：本轮摘要（状态/摘要/引用数）→ 学习模式 → 爱丽丝设置（折叠）→ 知识库（折叠）→ 学习计划（带 `已完成/总数 · 分钟`）→ 详情/调试（折叠：记忆/Agent Trace/检索/最近引用）。
- 本轮摘要是前端根据 `trace` + 最后用户问题 + `buildRoundSummary()` 生成。
- 侧栏保留知识库完整功能，顶部新增“知识库管理”链接到 `/library`。

### 1.7 材料管理页 `/library`（`client/src/library/LibraryPage.tsx`, `library.css`, `client/src/App.tsx`, `server/kb/store.mjs`）
- 独立页面：上传/拖拽、材料表格、搜索/格式/角色/状态筛选、重入库/删除/改角色、检索预览、引擎状态 chip、返回对话。
- `/api/materials` 扩展返回 `chunk_count`、`version_no`（`listMaterials` SQL）。
- 文档角色：`course` 课程 / `reference` 参考 / `artifact` 工件；工件不参与检索。
- 当前材料 188 份（页面显示 `RAG v3 · bge-m3 · rerank`）。
- v1 不做：学习状态/标签、回收站恢复 UI、预览按文件夹/角色过滤、运行体检。
- 浏览器实测：188 行、筛选 `Prompt` 2/188、检索预览 coverage + hits 正常（首次冷启动可能 ~9s）。

### 1.8 测试与构建
- `npm test`：**38/38 通过**（含 `server/turn-plan.test.mjs` 新测试）。
- `npm run build` 通过。
- 新增文件：`server/general.mjs`, `server/persona.mjs`, `server/turn-plan.mjs`, `server/turn-plan.test.mjs`, `client/src/library/LibraryPage.tsx`, `client/src/library/library.css`, `public/vrm-test.html`.
- 修改文件：见 `git diff --stat` / 本 commit。

## 2. 还没做 / 下一步（按之前讨论）

### 2.1 学习计划生成（高优先）
- 现状：plan 阶段仍走 `get_plan` + `composeMock` 模板；数据库是 seed 的 4 条计划，日期陈旧。
- 目标（已拍板）：按目标制定；每天 20 分钟；参考材料和错题；用户说“不想做 A”时先问一句为什么，再给替代方案；给 2–3 个方案。

### 2.2 出题双模式 + 考点清单（高优先）
- 现状：只有 `server/quiz.mjs` 固定 5 题型深度出题（概念/业务运用/取舍权衡/成本风险/验证指标）；首次出题约 48s。
- 目标（已拍板）：保留 5 题型为“深度模式”；新增“快速陪练”（3 题左右、可通识、混合题型）；深度模式先给 3–5 个考点清单，用户确认/换一批再出题。
- 可顺手优化：出题预生成/进度提示；当前 `generate_quiz` 超时 60s。

### 2.3 联网搜索（需用户先开通插件）
- MiMo 官方 Web Search 插件 `tools: [{type:'web_search', ...}]`，响应 `annotations` 带 url/title/summary/site_name/publish_time。
- 实测目前返回 `400 Param Incorrect: web search tool found in the request body, but webSearchEnabled is false`；用户需在 MiMo 控制台 Plugin Management 开通（约 5 分钟）。
- 计划：设置加“允许联网”开关（默认关，严格模式强制关）；材料没覆盖/用户说联网时调用；来源与材料引用分开；控制 `max_keyword`/`limit`；网页内容按不可信输入处理。

### 2.4 数字人“活”起来
- 待机只有渲染层呼吸/眨眼；没有 Idle Loop / Scheduler / 主动性 / 内态（energy/mood/curiosity/relationship）/ 桌面壳（Electron/Tauri）。
- 语音仍是按住说话（push-to-talk），没有 VAD/连续对话/打断。
- 后续可做：Idle Loop、主动开场、提醒、状态机（idle/thinking/speaking/sleepy）、连续语音。

### 2.5 记忆/学习数据
- 记忆仍是 `memory_summaries` summary + weak_points；材料问答会覆盖 summary（`upsertMemory` 覆盖而不是追加）——已知问题。
- `concept-map.yaml`（10 节点，mastery）和 `node_state` / `mastery_events` / `review_events` 表存在但**未接入**。
- 今日分钟、下次复习、节点掌握度、学习状态/标签、运行体检/成本账本都未做。
- 多用户/登录/部署/鉴权/成本未做。

### 2.6 已知验收缺口
- 完整 5 题测验 UI 闭环、页面行为、真实网络中断 fallback 未完整走查（API/事件/幂等已验）。
- SSE 续传按用户决定延期。
- ADR-0001 仍写“无覆盖时说材料没讲/不联网”，与现在的“通识兜底 A + 严格模式”不一致；建议更新 ADR/设计文档。

## 3. 运行方式

```bash
cd "F:/football agent"
npm test
npm run build
npm run agent        # 8787，主站 http://127.0.0.1:8787/
# 或
npm run stack        # 8787 + Vite 5173
```

- 材料管理：http://127.0.0.1:8787/library
- VRM 测试页：`npm run dev` 后 http://127.0.0.1:5173/vrm-test.html
- `.env` 需要：`MIMO_API_KEY`（`sk-...`）、`DEEPSEEK_API_KEY`、`BREEZE_API_KEY` / `BREEZE_VOICE_ID`、Ollama `bge-m3`、本地 rerank 模型。密钥不要写进文档/聊天。
- 当前会话启动的 8787 服务可能仍在后台；新会话若端口占用：
  ```bash
  netstat -ano | grep :8787
  taskkill //F //PID <pid>
  ```
  （`npm run agent` 的 npm 包装进程被停掉后，node 子进程可能仍占端口，要杀 LISTENING PID。）

## 4. 验证记录（本会话实际跑过）
- `npm test`：38/38。
- `npm run build`：通过（Vite 仅 chunk size 警告）。
- 20 次 probe（DB 副本、8788、`RERANK_ENABLED=false`）：0/20 fallback；p50 5.1s / p95 8.3s；无 raw JSON、无空答案。
- 主站真实发送：思考歪头 → 检索 progress → 文字随语音逐句出现 → 结束时回待机/摘要更新；本轮摘要“本轮讲解了「什么是 RAG？」，引用了 1 条材料。”
- `/library` 浏览器实测：188 份、筛选、检索预览（完整覆盖、返回 4 条）。
- VRM 测试页浏览器实测：开心点头、思考歪头、恢复待机。

## 5. 重要决策/约束（下个会话请保持）
- 不轻易改 `runTurn` / `harness` 核心；先保持 38 测试绿。
- 材料角色 `artifact` 不参与检索；不要把它当默认角色；课程/参考都参与检索（目前同权重）。
- 回答策略是 A：材料优先 + zero 自动通识兜底并标注；严格材料模式只说明当前模式。
- “联网”必须先让用户在 MiMo 控制台开通 Web Search，再实现；不要让搜索内容混入材料引用。
- 用 DB 副本做 probe/smoke，别污染用户 `data/agent-skeleton.db`；调用真实 LLM 前注意成本。
- 交付前跑 `npm test` + `npm run build`；UI 改动要看主站/图书馆实际页面。

## 6. 建议下一个会话使用的 skills
- `gstack`：按 AGENTS.md，任何编码任务先读 `F:\football agent\.agents\skills\gstack\SKILL.md`，选对应流程。
- `tdd`：做 Plan 生成 / 出题双模式时，先写测试/验收再实现。
- `code-review`：提交前审查 diff（Standards + Spec）。
- `handoff`：如果再次交接，用本文件模式继续。
