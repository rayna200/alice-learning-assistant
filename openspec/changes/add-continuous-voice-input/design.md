# Design

## Context

v2.6 的语音契约是"每轮点击两次"的按键式输入：`MIC_START` 开麦，`MIC_STOP` 关麦并开始 ASR；明确不做常听、不做语音打断、不做 AEC。当前 POC 只有 VRM 前端、表情和麦克风占位，BFF/ASR/TTS 尚未落地，因此本设计是输入层的增量改造，不涉及检索、测验、评分或概念地图。

现有可复用的契约：`sessions`/`turns`/`quiz_*` SQLite 模型、`/ws/turn` 事件、`latency_events`、错误信封、`display_text`/`speech` 分离、纯 reducer + effect 层的客户端状态机。约束：本地 BFF、浏览器不持有 provider key、不做 AEC、不做语音打断、Windows 开发环境。

## Goals / Non-Goals

**Goals:**

- 一次激活进入多轮连续语音会话，用户讲完一段后自动进入下一轮。
- 用 VAD + 端点判停替代"再点一次结束"，并提供可测试的状态机。
- 在无 AEC、无语音打断的前提下，避免 TTS 自我触发。
- 保持 v2.6 的检索、引用、5 题测验、独立评分、概念地图和数据契约不变。
- 提供可观测的 VAD/端点/续听延迟指标。

**Non-Goals:**

- 语音打断（barge-in）、回声消除（AEC）、唤醒词。
- 联网搜索、Agent 编排、检索/测验/评分逻辑变更。
- 多用户、远程部署、桌面壳。

## Decisions

### D1 — 会话级连续监听，而不是每轮按键

**选择**：点击一次「开始对话」进入会话，麦克风保持采集；VAD 自动切段、端点后自动续听；再次点击或静音 3-5 分钟结束。

**备选**：保留 v2.6 每轮 PTT；按住说话；唤醒词常听。

**理由**：连续学习对话不需要每轮一次按钮操作；唤醒词会引入误唤醒和隐私问题；显式点击开始/结束保留用户对麦克风的控制权。这是本 change 的**BREAKING** 交互变化。

### D2 — 客户端 VAD 负责反应，服务端 VAD 负责判定

**选择**：客户端用 WebRTC VAD 或 Silero WASM 产生 `speech_start`/`speech_end` 提示，驱动 UI 动效和 pre-roll；服务端在收到的 PCM 上独立跑 VAD + ASR final，作为端点权威判定。

**备选**：只用客户端 VAD（省服务端 CPU，但客户端时钟/噪声差异不可信）；只用服务端 VAD（UI 反应会晚）。

**理由**：本地 WS 带宽便宜，双端 VAD 成本可接受；客户端事件只作为提示，服务端判定保证一致性和可测试性。pre-roll 保留 200-300ms，避免吞掉第一个字。

### D3 — 600ms 静音 + 轻量语义延长

**选择**：基准端点 = 最后一段人声后 600ms 静音；若最新 partial 以「因为/然后/就是/所以/但是/如果/比如/也就是/我想/那个…」等未完成表达结尾，延长到 800-1000ms；用户重新开口则取消端点。最短语音 300ms，最长 60s，ASR final 最多再等 2s。

**备选**：纯静音 400/600/800ms；云端 LLM 语义判停；完全依赖 ASR provider 的 endpointing。

**理由**：400ms 误切率高；800ms 每轮多等 200ms，first audio 更难压到 2s；云端 LLM 会把判停本身变成一次网络往返。轻量后缀规则在本地完成，成本低、可解释、可测试。若 ASR provider 自带 endpointing，只把它作为 final 信号之一，仍保留服务端静音计时。

### D4 — 半双工门控替代 AEC 和语音打断

**选择**：收到 `tts_start` 后，客户端停止发送 PCM（麦克风可保持开启但丢帧），服务端忽略该窗口内的 VAD/ASR，不产生新 turn；`turn_done` 后等待 150-250ms 尾音排空，再发 `relisten`，客户端恢复采集。播放期间用户说话会被丢弃。

**备选**：AEC + 语音打断；只戴耳机、不门控；播放时直接关麦。

**理由**：用户明确不做 AEC、不做打断；门控是唯一能稳定避免 TTS 自触发的简单方案，且不需要额外音频处理。代价是播放期间无法插话，需要 UI 提示"爱丽丝正在说"；可选一个「停止朗读」按钮，但它是按钮控制，不是语音打断。

### D5 — 持久 WebSocket 会话协议

**选择**：会话级 `/ws/session`，一条连接承载多轮。客户端发送 `session_start`、持续 PCM、可选 `speech_start`/`speech_end` 提示、`session_end`；服务端发送 `session_ack`、`asr_partial`、`asr_final`、`llm_delta`、`tts_start`、二进制音频、`turn_done`、`relisten`、`error`。`turn_id` 在端点确认时分配。

**备选**：保留每轮 `/ws/turn`；上行 HTTP + 下行 SSE。

**理由**：一次鉴权/Origin 升级覆盖整个会话；事件天然有序；客户端状态机只需处理一条流。SSE 不适合上行音频，HTTP 上行会增加分块与重连复杂度。

### D6 — 显式状态机

**选择**：`idle`、`listening`、`user_speaking`、`endpointing`、`thinking`、`speaking`、`error`。删除 v2.6 的 `speaking + MIC_START → listening` 分支；`AUDIO_END` 回到 `listening`（自动续听），不是 `idle`；会话结束才回 `idle`。reducer 保持纯函数，麦克风/WS/音频作为 effect。

**备选**：保留 5 个状态，用布尔子状态表示说话/端点；事件驱动标志位。

**理由**：`user_speaking` 和 `endpointing` 是用户能看到的两个不同阶段，显式状态便于 UI 和测试；纯 reducer 可以在没有浏览器的环境下覆盖所有转移。

### D7 — 增量数据模型

**选择**：`sessions` 增加 `mode`、`ended_reason`；`turns` 增加 `end_reason`、`vad_started_at`、`vad_ended_at`；`latency_events` 增加 `vad_speech_start`、`vad_speech_end`、`endpoint_final`、`relisten`。不新增表。

**备选**：独立 `voice_sessions`/`voice_events` 表；事件溯源。

**理由**：现有 `sessions`/`turns` 已经承载会话和轮次，新增列可以复用 resume、quiz 状态和索引；独立表会增加 join 和迁移成本，v1 规模不需要。

### D8 — ASR 流式适配器

**选择**：ASR adapter 同时提供 `partial` 和 `final` 两种输出；优先使用 MiMo ASR 的流式能力；不支持则接 faster-whisper/FunASR 流式；两者都不可用时退回"端点后一次性识别"，并记录延迟退化。AI 术语热词表沿用 v2.6。

**备选**：只做批量 ASR；先只做 ASR final。

**理由**：端点判停和"在听"动效依赖 partial；但 partial 不是硬依赖，最坏情况可退回 final-only，功能不阻塞，只影响延迟和语义判停精度。Day 0 必须先验证 provider 能力。

## Sequence

```
Client                              BFF
  | session_start ------------------>|
  |<------------------- session_ack -|
  | PCM frames (listening) --------->|  client VAD + server VAD/ASR
  | speech_start (UI hint) --------->|
  | speech_end (UI hint) ----------->|  start 600ms endpoint timer
  |<------------------ asr_partial --|
  |<------------------ asr_final ----|  turn_id assigned
  |<------------------ llm_delta ----|
  |<------------------ tts_start ----|
  |  (client stops PCM)              |
  |<------------------ audio ---------|
  |<------------------ turn_done -----|
  |          drain 150-250ms         |
  |<------------------ relisten ------|
  | PCM frames (listening) --------->|  next turn, no click needed
```

## Risks / Trade-offs

- **[播放期间无法插话]** 用户说话被丢弃 → UI 显示"爱丽丝正在说"；可选「停止朗读」按钮；在 README 说明这是 v1 取舍。
- **[无 AEC 的尾音泄漏]** 扬声器外放时 TTS 尾音可能进入下一轮 → 150-250ms drain，服务端门控，实测后调 drain；建议耳机。
- **[VAD 误触发]** 环境噪声/键盘声被当成语音 → 最短 300ms、能量阈值、会话必须显式点击才开始、可选噪声基线校准。
- **[ASR partial 不稳定]** 语义延长可能误判 → 以服务端 final 为准；partial 抖动大时退回纯 600ms 静音；记录 `endpoint_extended` 便于调参。
- **[延迟从 1.5s 升到 2.0s]** 常听模式多了静音等待 → 新 SLO p50 ≤2.0s / p95 ≤2.5s；不要用 PTT 的 1.5s 验收。
- **[持久 WS 断线/后台休眠]** 标签页休眠或代理断开 → 客户端带 `session_id` 重连，服务端恢复会话状态；事件按 turn_id 幂等。
- **[双端 VAD 不一致]** 客户端提示与服务端判定不同 → 服务端权威；客户端只负责 UI，不影响 turn 归属。
- **[隐私]** 会话期间麦克风保持开启 → 显眼录音指示、静音超时自动结束、不把音频写到磁盘。

## Migration Plan

1. **数据迁移**：新增列使用默认值，不重写现有行；`sessions.mode` 默认 `continuous`，`ended_reason` 允许空；迁移可回滚（保留旧列/旧路径）。
2. **代码路径**：新增 `voice-input` 模块和 `/ws/session`；保留文本模式；不改检索、quiz、concept-map、security 代码。
3. **灰度**：用 `voice_mode` 配置控制 `continuous`/`ptt`/`text`；连续模式出问题时切回 `ptt` 或 `text`，不需要回滚数据库。
4. **测试**：更新 v2.6 测试计划的 A/C/I 部分；退役 PTT 专属 A1/A2/A6/A13/A14/A16；新增连续会话、VAD、端点、门控、自动续听、断线重连用例。
5. **文档**：v2.6 保持冻结；本 change 归档后把 `voice-input` 主 spec 写入 `openspec/specs/voice-input/spec.md`，并在 `docs/design` 增加 v2.7 输入层说明（或由 OpenSpec 归档生成）。

## Open Questions

- MiMo ASR 是否提供流式 partial 和端点信号？Day 0 验证；不支持则走 D8 的 fallback，不改变 spec。
- WebRTC VAD 还是 Silero WASM？按包体积、误触发率和浏览器兼容性实测后选，不影响 spec。
- 静音超时默认 3 分钟还是 5 分钟？做成配置，默认 3 分钟。
- 是否在 UI 提供「停止朗读」按钮？它是显式控制，不是语音打断；可在 UI 任务中决定。
