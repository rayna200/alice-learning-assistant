# 简历与面试素材（Alice Learning Assistant）

## 一句话定位

**学前教育 × 全栈 AI 应用**：把 RAG 知识库、程序主导的 Agent 状态机、独立评分测验、目标计划闭环、3D VRM 数字人和连续语音做成本地可运行、可测试的完整系统。

## 目标岗位与叙事重点

结合学前教育专业背景，适合投递：

| 方向 | 叙事重点 | 作品集证据 |
|---|---|---|
| 教育科技 / 教育产品 / 教研 | 学习目标 → 计划 → 测验 → 错题回流 → 调整计划的完整学习闭环；教师/家长可理解的反馈与不排名原则 | `README.md`、`ARCHITECTURE.md`、学习闭环演示 |
| 儿童 AI / 陪伴产品 / 学习体验 | 3D VRM 数字人、语音连续听、待机主动 presence、温和语气与儿童安全边界 | `docs/PERSONA.md`、`docs/DEMO.md` |
| 研究助理 / AI 应用工程 | RAG 检索校准、引用校验、独立评分、可复现评估脚本、自动化测试 | `docs/EVALUATION.md`、`server/*.test.mjs` |
| 治愈 / 情绪陪伴（非临床） | 陪伴感与边界设计：学习压力下的共情、休息提醒、不诊断/不替代专业帮助 | `docs/PERSONA.md`、待机主动性、语气设置 |

> 学前教育背景是差异化优势：你不仅能把 AI 应用做出来，还能从儿童/学习者视角设计安全的交互边界与学习节奏。

---

## 中文简历项目描述（可直接粘贴后微调）

**爱丽丝 · AI 学习搭子（Alice Learning Assistant）｜学前教育 × 全栈 AI 应用（个人项目）**

- 设计并实现本地全栈 AI 学习系统：React 19 + TypeScript + Fastify + SQLite + RAG + 多模型编排 + Three.js VRM 数字人。
- 结合学前教育专业背景，定义学习陪伴数字人的人设、语气与安全边界（儿童/学习压力场景不诊断、不替代专业帮助、数据最小化与家长/教师可控），见 `docs/PERSONA.md`。
- 构建可溯源 RAG 链路：多格式文档入库、章节父子索引与 chunk 切分、bge-m3 向量 + SQLite FTS5 词法 + RRF 融合、本地 cross-encoder rerank、coverage 阈值校准与引用校验；20 题盲测 0 兜底、本机 p50 5.1s / p95 8.3s。
- 设计“程序主导、模型受控”的 Agent Runtime：确定性状态机掌握学习流程，模型只在工单边界内决策；结构化 JSON 校验/修复/兜底、SSE 流式、`Idempotency-Key` 幂等重放、完整 trace 落库。
- 实现测验与学习闭环：5 题型深度测验 + 3 题快速陪练 + 考点清单确认；DeepSeek 独立评分；错题回流与目标快照计划生成 / 两轮协商；并行单题生成将快速出题从约 50s 降至约 16–23s。
- 实现语音与数字人体验：VRM 表情/动作/口型，MiMo ASR + Breezeblue TTS，句子级文字/语音同步；本地能量 VAD 连续听（200ms 最短人声、800ms 端点静音、半双工门控）；空闲待机与主动提醒。
- 建立 58 项自动化测试、检索/评分评估脚本与设计/验收文档，保证核心链路可回归。

## 英文简历关键词

- **Full-stack AI application**: React 19, TypeScript, Vite, Fastify, Node.js, SQLite (`node:sqlite`), REST, SSE
- **RAG pipeline**: multi-format ingestion, `bge-m3` embeddings, hybrid retrieval (dense + SQLite FTS5 + RRF), cross-encoder reranking, calibrated coverage, citation validation
- **LLM orchestration**: structured JSON validation/repair, provider fallback, bounded tool loop / workcard, idempotent streaming, traceability
- **AI assessment**: grounded question generation, 5 business question types, independent grader model, rubric scoring, weak-point feedback loop
- **Digital human**: Three.js / VRM, affect/expression/motion mapping, MiMo ASR + Breezeblue TTS, sentence-level voice/text sync, energy VAD continuous listening with half-duplex gating
- **Engineering**: 58 automated tests, evaluation/probe scripts, design docs/ADRs

## 可选英文 Bullets

- Built a local full-stack AI learning companion (React 19 + Fastify + SQLite + Three.js VRM) with a goal-scoped learning loop: goal archive/snapshot, 7-day plan generation, quick practice, deep quiz topics, independent grading, and weak-point feedback.
- Designed a traceable RAG stack (chapter/section parent-child indexing, bge-m3 dense + FTS5 lexical retrieval, RRF, ONNX cross-encoder rerank, calibrated coverage and citation checks), verified with a 20-question probe (0 fallback, p50 5.1s / p95 8.3s locally).
- Implemented a program-owned Agent runtime: deterministic state machines, bounded tool loop, structured-output validation/repair, SSE streaming with idempotency replay, and SQLite persistence of turns/tools/events.
- Reduced quick-practice generation latency from ~50s to ~16–23s via parallel single-question fast-model calls with strict validation; improved 5-question deep quiz acceptance to 9/10 type and 10/10 comprehension under an independent judge.
- Delivered a VRM digital human experience with expression/motion plans, MiMo ASR, Breezeblue TTS, sentence-level sync, local VAD continuous listening, and idle proactive presence.

---

## 面试讲述要点（可展开 3–5 分钟）

1. **为什么不是“把问题丢给 LLM”**
   - 学习流程中题数、评分、进度、计划变更不可被模型随意改变，因此用程序状态机 + 工单边界让模型只做局部决策。
2. **RAG 如何防幻觉 / 可溯源**
   - 入库有章节父子索引与版本；检索是 hybrid + RRF + rerank；输出必须给 used chunk ids，程序重建引用并校验 quote；材料未覆盖明确说明。
3. **为什么评分要用不同模型**
   - 出题 MiMo、评分 DeepSeek，避免自评偏差；评分失败不回退出题模型；rubric/band/missing_points 结构可审计。
4. **目标快照解决什么**
   - 换主目标后旧窗口不能被新目标污染；`learning_goals` 归档 + conversation snapshot + `plan/quiz goal_id` 隔离。
5. **性能优化案例**
   - 快速陪练原单次大请求 ~50s → 拆成 3 个并行单题快模型请求 + 精简 schema + 更少 chunk → ~16–23s；计划 3 方案也并行化到 ~15s。
6. **语音 / 数字人链路**
   - TTS 24k 流式队列 + 句子级事件驱动文字与口型；连续听用纯状态机 VAD（可单测）+ 半双工门控，第一版不引入 AEC 复杂度。
7. **工程取舍 / 诚实边界**
   - 本地单用户、无登录部署；连续语音不是 AEC/barge-in；概念图 mastery/review 调度未接入；联网搜索延期（ADR-0001）。

## 可量化指标（简历用，注明本机实测）

- 自动化测试：**58/58**
- RAG 盲测：**0/20 fallback**，本机 **p50 5.1s / p95 8.3s**
- 出题 / 评分验收：题型 **9/10**，理解 **10/10**；评分 overall band **9/10**（模型实答 7/8、跳过 2/2）
- 快速陪练出题：**~50s → ~16–23s**
- 计划 3 方案并行生成：**~15.8s**
- 当前主要模块：RAG v3、目标/计划闭环、深度+快速测验、独立评分、VRM 数字人、ASR/TTS、VAD 连续听、待机主动性
