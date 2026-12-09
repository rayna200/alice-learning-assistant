# Proposal

## Why

v2.6 的语音交互是"每轮点击两次"的按键式输入：点一下开始录，再点一下结束。POC 验证发现这种节奏会打断连续学习对话——用户讲完一段后必须再点一次才能继续，问到一半停下来思考也会被按钮操作打断。把输入层改为"点击一次进入连续对话，VAD 自动切段和端点判停"，可以让对话自然连续，同时保留"不打断、不做回声消除"的简单边界。

本次改动只动输入层；检索、引用、5 题测验、独立评分、概念地图、数据契约都不变。

## What Changes

- **连续会话**：点击一次「开始对话」后麦克风保持采集；再次点击或静音 3-5 分钟结束会话。
- **VAD 切段 + 端点判停**：客户端 VAD 负责快速反应，服务端做最终端点判定；基准为 600ms 静音，未完成表达（如"因为/然后/就是"）延长到 800-1000ms。
- **持久 WebSocket 会话**：从每轮一条连接改为整个会话一条连接，新增 `session_start`、`asr_partial`、`asr_final`、`tts_start`、`turn_done`、`relisten` 等事件。
- **半双工门控**：TTS 播放期间客户端停送音频、服务端忽略 VAD/ASR；播放结束 + 150-250ms 尾音排空后自动恢复监听。不做 AEC，不做语音打断。
- **状态机调整**：新增 `user_speaking`、`endpointing` 状态；删除 `speaking + MIC_START` 语音打断分支；`listening` 在每轮结束后自动恢复而不是回到 `idle`。
- **观测与数据**：`sessions` 增加 `mode`/`ended_reason`；`turns` 增加 `end_reason`/`vad_started_at`/`vad_ended_at`；`latency_events` 增加 VAD/端点/续听事件。
- **BREAKING**：替换 v2.6 §4 的 PTT 状态机语义，以及测试计划中依赖"每轮点击开始/结束"和语音打断的用例。

明确不做：语音打断、AEC、联网搜索、Agent 编排、检索/测验/评分逻辑变更。

## Capabilities

### New Capabilities

- `voice-input`: 连续语音输入会话的生命周期、VAD 语音段切分、端点判停、半双工门控、WebSocket 会话协议和延迟指标。

### Modified Capabilities

- 无（项目当前没有已归档的 specs）。

## Impact

- **客户端**：`client/src/audio`（采集、VAD、pre-roll、门控）、`client/src/state`（状态机）、`client/src/ui`（会话控制与"在听/说话中"提示）。
- **服务端**：新增 `server/src/voice`（会话管理、服务端 VAD、端点判定、ASR 流式适配）、WS 路由从 `/ws/turn` 扩展为 `/ws/session`。
- **共享类型**：`shared/voice-events.ts` 定义客户端/服务端事件 schema。
- **数据**：SQLite 迁移增加 `sessions.mode/ended_reason`、`turns.end_reason/vad_started_at/vad_ended_at`；`latency_events` 新事件名。
- **依赖/验证**：VAD 选型（WebRTC VAD 或 Silero WASM）、MiMo ASR 是否支持流式 partial（否则接 faster-whisper/FunASR 流式）、扬声器外放下的门控效果。
- **文档与测试**：v2.6 设计保持冻结，本 change 作为 v2.7 输入层增量；同步更新测试计划的 A/C/I 部分并新增 VAD/端点/门控/自动续听用例。
