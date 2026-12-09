# Engineering Review — v3 Design（连续语音输入 + 学习闭环）

Date: 2026-12-08
Target: `docs/design/current-v3.md`（612 行，18 节）
Review mode: 按 gstack `plan-eng-review` 的 Scope Challenge → Architecture → Code Quality → Test → Performance 框架；计划级审查，不改实现代码。
Outside voice: **不可用** — 本机未安装 Codex CLI，未运行独立外部评审；以下为单一评审者的结论。

## Verdict

**READY FOR IMPLEMENTATION WITH PREREQUISITES**

v3 的设计合同足够完整、可操作；本机硬件满足运行基线。但当前仓库还是 greenfield：BFF、SQLite、测试、doctor/setup 尚未落地，且 Ollama、MiMo LLM/ASR key、DeepSeek key 尚未配置。M1-M3 必须先完成，M4 语音输入才能开始。

## Scope Challenge

- **Target**：612 行、18 节；输入层新增约 8-12 个文件（client audio/state、server voice、shared events、migration、tests）。复杂度门槛会触发，但设计已经采用较小的 arrangement：**一个 Node 进程、一个 BFF、client audio/state + server voice 模块、无新服务/新进程**；不需要进一步拆服务。
- **Already done**：前端 POC（VRM、表情、麦克风占位）可构建；`npm run build` 通过（2026-12-08，bundle 988KB / gzip 258KB）。BFF/DB/tests 不存在。
- **Minimum changes**：v3 只改输入层；检索、引用、5 题测验、评分、概念地图、数据契约保持 v2.6。web search/Agent/barge-in/AEC 已明确移到 v4，没有 scope creep。
- **Numbers**：本机 i5-13500H / 16GB / Iris Xe / F: 191GB 空闲；Node 24.21；better-sqlite3 13.2.0 要求 Node >=22（npm registry 已确认）；VRM 17MB。
- **Deferred asks**：v4 candidates 已写清挂载位置，没有偷偷纳入 v3。

## Architecture Review

**Boundaries**

- 客户端：麦克风采集、客户端 VAD 提示、播放、UI 状态机。
- 服务端：session/turn/quiz 状态、服务端 VAD、端点判定、ASR 适配、检索、生成、评分。
- BFF：provider 调用与密钥；浏览器不持有 key。
- `shared/voice-events.ts`：事件 schema 单一来源，避免 client/server 手抄。

**Data flow**

`离线入库 → 概念地图 → 在线 mic/VAD/ASR → 端点 → 检索 → 覆盖门 → LLM → speech/display 分离 → TTS → 前端事件`；检索在生成前，v3 无 web search；quiz 是独立第二条闭环。顺序正确。

**Design-twice**

| 形状 | 说明 | 取舍 |
|---|---|---|
| A. 服务端权威 VAD + 端点（选中） | 客户端 VAD 只做 UI 提示；服务端独立 VAD + ASR final 判定 | UI 反应快，判定一致，可测试；实现稍多 |
| B. 客户端 VAD/端点 | 服务端只做 ASR | 文件更少，但客户端时钟/噪声差异不可信，端点不可复现 | 未选 |

理由：端点错误会让整个对话错位，必须服务端权威；客户端只做提示。B 的"文件少"不足以抵消一致性风险。

**Red flags**

- **Shallow module 风险**：`server/voice` 如果只是把 VAD/ASR/端点转发给 provider，会变成 pass-through。修正：端点策略、gating、turn 组装必须在 `voice` 模块内拥有；provider adapter 只做协议转换。
- **Split ownership**：服务端拥有端点，客户端只发 `speech_start/end` 提示，规则已写清。
- **Hand-synced list**：事件 schema 放 `shared/voice-events.ts`，禁止 client/server 各维护一份。
- **Temporal decomposition**：VAD→ASR→端点→检索→LLM→TTS 是流水线，但模块按"知识归属"分（voice / retrieval / generation），不是按执行顺序拆文件。

**Failure modes**

- ASR 无 partial → final-only，端点退回静音计时；已写。
- TTS 返回 MP3/Opus → 适配器统一 PCM16 24k；已补。
- 扬声器尾音泄漏 → 半双工门控 + 150-250ms drain；已写。
- 代理/云 provider 不可达 → `PROVIDER_ERROR` 可重试，不编造答案；已补降级行。
- WS 断线/后台休眠 → 带 session_id 重连；已写。
- 麦克风拒绝/ASR 空/超时 → 文本模式或重试；已写。

**Security**

Origin allowlist + per-run token + WebSocket upgrade 校验 + 上传限制 + HTML sanitize + 日志不记正文/音频；已写。

## Code Quality Review

- 模块结构合理：`client/src/audio`、`client/src/state`、`server/src/voice`、`shared/voice-events.ts`、SQLite migration、tests；没有为每轮建新服务。
- 错误处理：`ENDPOINT_TIMEOUT`、`WS_RECONNECT_FAILED` 保留；移除了与 `session_closed(silence_timeout)` 重复的 `SESSION_TIMEOUT`；空 ASR 不建 turn、不调 LLM。
- 数据模型：`sessions.mode/ended_reason`、`turns.end_reason/vad_*` 增量迁移；`end_reason` 只保留 `vad_silence/max_duration/session_end/error`，避免 `asr_empty/abort` 语义漂移。
- 避免过早抽象：没有通用事件总线、没有插件系统、没有多 Agent；SQLite 精确 cosine 对 20-50 chunk 足够。

## Test Review

**Framework**：v2.6 计划用 Vitest + RTL + Playwright；当前 `package.json` 没有 `test` 脚本，属于 M1 任务。CI 用 Fastify `inject` + in-memory SQLite；provider 用 fixture；语音用 fake mic + 录制 PCM；VAD/端点用 fake clock。

**Planned coverage（greenfield，全部为 planned gap）**

```
CODE PATHS                                            USER FLOWS
[+] client/src/audio                                  [+] Continuous conversation
  ├── [GAP] session start / end / auto re-arm           ├── [GAP] [→E2E] 10 turns, one click
  ├── [GAP] speech_start reaction ≤300ms                ├── [GAP] [→E2E] speak during TTS (gated)
  ├── [GAP] pre-roll clear on tts_start/relisten         └── [GAP] [→E2E] mic denied → text mode
  └── [GAP] gating during speaking                    [+] Error states
[+] server/src/voice                                    ├── [GAP] ASR empty / timeout
  ├── [GAP] endpoint 600ms + extension + min/max         ├── [GAP] WS disconnect → reconnect
  ├── [GAP] ASR partial/final + final-only fallback      └── [GAP] provider/network down
  ├── [GAP] session creation / auth / turn_id
  └── [GAP] turn persistence / end_reason             [+] Evaluation
[+] shared/voice-events                                 ├── [GAP] endpoint false-cut <5%
  └── [GAP] event schema / order                        ├── [GAP] no self-trigger (speakers)
                                                        └── [GAP] first_audio p50/p95
COVERAGE: 0/0 implemented (greenfield); all paths are planned tests
GAPS: continuous session, VAD/endpoint, gating, relisten, reconnect, latency
```

**v2.6 test plan delta**：退役 A1/A2/A6/A13/A14/A16/I3；改写 C1/C2/C10/I5；新增 A18-A29、C11-C12、I9-I11。学习闭环/检索/评分/安全用例继续有效。

**LLM/eval**：quiz 10-20 用例一致率 ≥80%；persona 5-10；retrieval 5/5/5 + hard negatives；voice endpoint 20 条误切率 <5%。

## Performance Review

| 项 | 结果 |
|---|---|
| CPU | i5-13500H（12C/16T）满足；Node/SQLite/Playwright 无压力 |
| RAM | 16GB 够用但偏紧；Edge + Ollama bge-m3 + Node + Playwright 同时跑建议 `OLLAMA_MAX_LOADED_MODELS=1`、`OLLAMA_NUM_PARALLEL=1` |
| GPU | Intel Iris Xe，无 NVIDIA；WebGL2 渲染 17MB VRM 可行；本地 LLM/大 ASR 不可行，走云端 |
| Disk | F: 191GB 空闲；模型 + Chromium 约 2-3GB |
| SQLite | 20-50 chunk 精确 cosine <1ms；索引齐全；无 N+1 |
| 首音预算 | 600ms 静音 + 100ms 端点 + 150ms 检索 + 450ms LLM + 350ms TTS + 100ms 播放 = 1.75s；p50 2.0s 留 250ms 余量 |
| 前端 bundle | 988KB / gzip 258KB；本地应用可接受，非阻塞 |
| 网络 | 云 provider + 代理是单点；`doctor` 要做可达性检查；失败走 `PROVIDER_ERROR` |

## Findings Fixed in v3

| # | 发现 | 修复 |
|---|---|---|
| 1 | 缺 setup/hardware/provider 矩阵 | 新增 §12.5：硬件基线、本机实测、runtime、provider readiness、setup/doctor、代理、Windows 排障 |
| 2 | text 模式与状态机矛盾 | §7 改为 `idle + TEXT_TURN → thinking`、`thinking + TURN_DONE → idle`；明确不进入 VAD 状态 |
| 3 | 未写 session 创建路径 | §6.1/§6.2 明确必须先 `POST /api/sessions`，WS 不得自建 session |
| 4 | `turns.end_reason` 含 `asr_empty/abort` 但语义不符 | 改为 `vad_silence/max_duration/session_end/error`；空 ASR 不建 turn |
| 5 | ASR final 2s 与 ASR 10s 超时冲突 | §4.3/§8 统一：端点后 2s 宽限，仍无 final 走 10s/1 次重试，最终 `ENDPOINT_TIMEOUT` |
| 6 | first_audio 预算加总超过 2.0s | §8 补预算口径：ASR final 在静音窗口内完成，1.75s + 250ms 余量 |
| 7 | 门控期间 pre-roll 可能重放 | §4.4 要求 `tts_start`/`relisten` 清空 pre-roll |
| 8 | 未写 getUserMedia 约束 | §4.3 加 16kHz 单声道、`echoCancellation:false`、MediaStream 保持 |
| 9 | TTS/ASR 格式未归一 | §6.1 要求 ASR 接受 PCM16 16k（WAV 由 BFF 封装）；TTS 统一 PCM16 24k |
| 10 | `SESSION_TIMEOUT` 与 `session_closed` 重复 | §6.3 移除 `SESSION_TIMEOUT`，静音超时只走 `session_closed` |
| 11 | 缺 `playback_end` 指标 | §5 的 `latency_events` 增加 `playback_end` |
| 12 | 服务端 VAD 实现未定 | §4.3/§16 明确能量门或 Silero，Day 0 选型 |
| 13 | 测试计划缺口未列 | §13.3 增加 v2.6 test plan delta |
| 14 | Day 0 未覆盖本机 runtime | §16 增加 Node/better-sqlite3、Ollama、ffmpeg/Python、浏览器、代理、本机基线 |
| 15 | 未写当前仓库前置 | §15.2 明确当前只有前端 POC，M1-M3 是 M4 硬前置 |
| 16 | 代理未纳入设计 | §12.5 要求 BFF 支持 `HTTPS_PROXY`/`HTTP_PROXY`，doctor 检查 |
| 17 | 网络故障无降级行 | §12 降级矩阵增加网络/代理不可达 → `PROVIDER_ERROR` |
| 18 | 构建产物 `dist/` 会被提交 | `.gitignore` 增加 `dist/` |

## Remaining Prerequisites / Risks

1. **M1-M3 未实现**：BFF、SQLite、文本模式、检索/LLM、quiz 尚未落地；`tasks.md` 1.1 是硬前置。
2. **Ollama/bge-m3 未安装**：默认 embedding 路径不可用；需 `winget install Ollama.Ollama` + `ollama pull bge-m3`。
3. **MiMo LLM/ASR key、DeepSeek key 缺失**：当前 `.env` 只有 Breeze TTS；完整学习闭环需要补齐。
4. **MiMo ASR 流式能力未知**：不支持 partial 时退回 final-only，端点精度/延迟会退化。
5. **无 NVIDIA**：本地 LLM/大 ASR 不可行，云 provider + 代理是单点；网络故障时只能降级，不能离线完成闭环。
6. **Python 3.13 + faster-whisper**：CTranslate2 wheel 可能缺失；本地 ASR 兜底需 3.11/3.12 venv 或放弃。
7. **16GB RAM 偏紧**：同时跑 Edge + Ollama + Node + Playwright 时需限制 Ollama 并发。
8. **Outside voice 不可用**：Codex 未安装，本次只有单一评审者；建议网络/Codex 可用后补一次外部评审。
9. **VRM 实机 FPS 未测**：`npm run build` 通过、资产 17MB 已就位；需 `npm run dev` 在 Edge 里做一次视觉确认。

## Conclusion

设计层面已经完整到可以实施；硬件层面满足基线；真正的阻塞是**仓库还是 greenfield + 三个外部依赖未就绪**，不是设计文档本身。按 M0 → M1 → M2 → M3 → M4 → M5 推进即可。
