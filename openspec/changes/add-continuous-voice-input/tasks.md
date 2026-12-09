# Tasks

## 1. 契约与骨架

- [ ] 1.1 确认前置条件已存在：BFF 骨架、`sessions`/`turns`/`quiz_*` 表、文本模式 WS、`latency_events`；缺失则停止本 change，先完成 v2.6 的 T2/T3。验证：启动现有 BFF 并跑通现有 session/turn 测试。
- [ ] 1.2 在 `shared/` 定义 `voice-input` 事件类型（`session_start`、`asr_partial`、`asr_final`、`llm_delta`、`tts_start`、`turn_done`、`relisten`、`error`），并在 BFF 注册 `/ws/session` 路由骨架。验证：`tsc --noEmit` 通过，事件 schema 单测通过。

## 2. 数据与状态机

- [ ] 2.1 增加 SQLite 迁移：`sessions.mode/ended_reason`、`turns.end_reason/vad_started_at/vad_ended_at`，并登记 `latency_events` 新事件名。验证：迁移测试通过，旧数据行不被重写，`schema_version` 递增。
- [ ] 2.2 实现连续会话的纯 reducer：`idle`/`listening`/`user_speaking`/`endpointing`/`thinking`/`speaking`/`error`，包含自动续听、会话结束、无语音打断分支。验证：状态机单测覆盖规格中全部场景，effect 序列断言通过。

## 3. 客户端采集、VAD 与 UI

- [ ] 3.1 实现客户端音频采集：PCM16 16kHz 单声道、20ms 帧、200-300ms pre-roll；会话期间保持 MediaStream，播放期间丢帧。验证：fake 音频设备测试产出正确格式与 pre-roll。
- [ ] 3.2 接入客户端 VAD（WebRTC VAD 或 Silero WASM），输出 `speech_start`/`speech_end` 提示并驱动 UI 动效；最短语音 300ms 在客户端先过滤。验证：录制的语音/噪声 fixture 测试通过，误触发率有记录。
- [ ] 3.3 实现会话控制 UI：开始/结束对话、聆听指示、播放中提示、错误与文本模式兜底。验证：Playwright 覆盖开始→多轮→结束，以及麦克风拒绝→文本模式。

## 4. 服务端 VAD、端点与 ASR

- [ ] 4.1 实现服务端 VAD + 端点计时：600ms 静音、未完成表达延长到 800-1000ms、重新开口取消、最短 300ms、最长 60s。验证：用录制 PCM fixture 覆盖全部端点场景，事件顺序断言通过。
- [ ] 4.2 实现 ASR 流式适配器：partial + final、热词、超时重试；Day 0 验证 MiMo ASR 能力，不支持则接 faster-whisper/FunASR 流式，仍不支持则退回 final-only。验证：Day 0 记录写入文档，mock provider 集成测试通过，fallback 路径有测试。
- [ ] 4.3 实现 turn 组装与持久化：端点确认时分配 `turn_id`，写入 `end_reason` 与 VAD 时间戳，维护最近 12 轮历史。验证：集成测试检查 `turns` 行、`turn_id`、结束原因和历史上限。

## 5. 半双工门控、续听与重连

- [ ] 5.1 实现半双工门控：`tts_start` 后客户端停送 PCM、服务端忽略窗口内音频；`turn_done` 后等待 150-250ms 再发 `relisten`，自动恢复 listening。验证：集成测试证明播放期间不产生 ASR/turn，`relisten` 后下一轮可正常开始。
- [ ] 5.2 实现会话结束：点击结束、静音 3-5 分钟超时、错误结束；关闭麦克风/WS 并记录 `ended_reason`。验证：E2E 覆盖两种结束路径，资源清理断言通过。
- [ ] 5.3 实现持久 WS 重连：客户端带 `session_id` 重连，服务端恢复会话状态，事件按 `turn_id` 幂等。验证：模拟断线/后台休眠后恢复，重复事件不产生重复 turn。

## 6. 观测与验收

- [ ] 6.1 记录 VAD/端点/播放/续听延迟事件并输出 p50/p95 报告。验证：10 轮脚本从 `latency_events` 生成报告，事件顺序断言通过。
- [ ] 6.2 更新测试计划：退役 PTT 专属 A1/A2/A6/A13/A14/A16，新增连续会话、VAD、端点、门控、自动续听、重连用例；同步 `docs/design` 的 v2.7 输入层说明。验证：测试计划与实现逐条对应，`openspec validate` 通过。
- [ ] 6.3 完成人工验收：扬声器与耳机各 10 轮连续对话；无自触发、无吞首字、端点误切率 <5%、first audio p50 ≤2.0s / p95 ≤2.5s。验证：验收记录与延迟报告归档到 change 目录。

## Workflow follow-up

- 评审通过后归档 change，并把 `voice-input` 主 spec 写入 `openspec/specs/voice-input/spec.md`。
- 归档后确认 v2.6 冻结文档与主 spec 的引用关系没有冲突。
