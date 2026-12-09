# Design v3 — 二次元陪伴型数字人（连续语音输入 + 学习闭环）

Date: 2026-12-08
Status: **LOCKED — IMPLEMENTATION CONTRACT** (v3, 2026-12-08)
Supersedes: `docs/design/current-v2.6.md` (v2.6, 2026-12-05)
Related change: `openspec/changes/add-continuous-voice-input`（`voice-input` capability）

> **Lock rule**：本文档是 v3 的唯一实现依据。任何行为、接口、状态机、数据模型或验收阈值的改动，必须新增 OpenSpec change 或 addendum；不得静默修改本文档。v2.6 保留为历史合同，不再作为实现依据。

> **Normative scope**：§1-§14 有约束力；§15.3 与 §16 是信息性规划说明。文档级状态就是锁，章节不单独标注。

## 0. Lock record

### 0.1 Why v3

v2.6 的语音输入是"每轮点击两次"的按键式交互：点一下开麦，再点一下结束并开始 ASR。POC 验证发现这种节奏会打断连续学习对话——用户讲完一段后必须再点一次，问到一半停下来思考也会被按钮打断。v3 把输入层改为：

> **点击一次进入连续对话 → 麦克风保持采集 → VAD 切分语音段 + 端点判停 → 自动进入下一轮 → 点击或静音 3-5 分钟结束。**

v3 只改输入层。检索/引用、5 题测验、DeepSeek Flash 独立评分、概念地图、数据契约、安全与降级保持 v2.6。

### 0.2 What changes vs v2.6

| 变更 | 类型 | 说明 |
|---|---|---|
| 连续语音会话 | **BREAKING** | 一次点击开始，多轮自动续听；点击或静音超时结束 |
| VAD + 端点判停 | **BREAKING** | 600ms 静音 + 轻量语义延长；最短 300ms、最长 60s |
| `/ws/turn` → `/ws/session` | **BREAKING** | 会话级持久 WS；`turn_id` 在端点确认时分配 |
| 半双工门控 | 新增 | TTS 播放期间停送/忽略音频；不做 AEC、不做语音打断 |
| 状态机 | **BREAKING** | 新增 `user_speaking`/`endpointing`；删除语音打断分支；`AUDIO_END → listening` |
| 数据模型 | 增量 | `sessions.mode/ended_reason`；`turns.end_reason/vad_*`；`latency_events` 新事件 |
| 延迟 SLO | 调整 | 常听模式 p50 ≤2.0s / p95 ≤2.5s；first reaction ≤300ms |
| 测试计划 | 增量 + 退役 | 退役 PTT 专属用例；新增 VAD/端点/门控/续听/重连用例 |

### 0.3 Explicitly not in v3

以下内容不在 v3，任何实现不得提前引入：

- 语音打断（voice barge-in）与回声消除（AEC）。
- 唤醒词、常听待机。
- 联网搜索、网页抓取。
- Agent 编排、tool calling、多 Agent。
- 多文档库、长期记忆、桌面壳（M2）。
- 多用户、远程部署、模型微调。

v4 的挂载位置见 §15.3。

### 0.4 Contract index

| 合同 | 章节 | 工件 |
|---|---|---|
| 产品与进程拓扑 | §1 | 本文档 |
| 系统不变量 | §2 | 本文档 |
| 离线知识准备 | §3 | 主 spec（归档后） |
| 在线交互管线 | §4 | `voice-input` spec |
| 数据模型 | §5 | `voice-input` spec + 主 spec |
| API / 传输 | §6 | `voice-input` spec + 主 spec |
| 客户端状态机 | §7 | `voice-input` spec |
| 延迟与感知 | §8 | `voice-input` spec |
| 检索与引用 | §9 | 主 spec |
| 测验与评分 | §10 | 主 spec |
| 概念地图与掌握度 | §11 | 主 spec |
| 安全与失败处理 | §12 | 主 spec |
| 评测模型 | §13 | 主 spec + `voice-input` spec |
| 验收标准 | §14 | 本文档 |
| 实施计划 | §15 | `openspec/changes/add-continuous-voice-input/tasks.md` |

## 1. Product and process topology

**Product**：二次元、陪伴型数字人爱丽丝（Alice），陪用户学 AI / Agent；不用时是桌面宠（M2）。讲解按产品/方案视角，硬标准是"12 岁表弟能听懂"。

**One Node process in production; one port.**

- Dev: `npm run dev` 启动一个 Fastify 进程 + Vite middleware（HMR）+ `/api` 同端口。
- Prod: `npm run build` 构建前端；`npm start` 由 Fastify 服务 `client/dist` + `/api` + `/ws/session`。
- BFF 只绑定 `127.0.0.1`。
- 浏览器不持有任何 provider key；所有 provider 调用经 BFF。

**State ownership**：

- 客户端拥有：麦克风采集、VAD 提示、音频播放、视觉状态机、UI 临时状态。
- 服务端拥有：session/turn/quiz 状态、对话历史、检索结果、评分记录。
- 客户端**不得**发送对话历史，也不得持有 quiz answer key。

## 2. System invariants

以下不变量是 v3 的硬约束，任何实现不得违反：

- **INV-1（Provider 边界）**：浏览器 MUST NOT 持有 provider key；所有 ASR/LLM/TTS/embedding/评分调用 MUST 经 BFF。
- **INV-2（状态归属）**：服务端 MUST 拥有 session/turn/quiz 状态；客户端 MUST NOT 发送对话历史。
- **INV-3（材料诚实）**：材料内回答 MUST 带 chunk 引用；材料未覆盖 MUST 明确说"这份资料没讲"，通用知识 MUST 标注"通用知识（非材料）"；MUST NOT 把参数知识伪装成材料内容。
- **INV-4（评分独立）**：测验评分 MUST 使用 DeepSeek Flash 独立完成；MUST NOT 回退到 MiMo；mastery MUST 由用户手动确认。
- **INV-5（语音输入）**：一次激活 MUST 进入连续会话；端点 MUST 由服务端基于 VAD + ASR final 判定；MUST NOT 做语音打断；MUST NOT 做 AEC；TTS 播放期间 MUST 半双工门控。
- **INV-6（语音/显示分离）**：TTS 输入 MUST 只含 `speech`；citation、chunk ID、答案要点 MUST NOT 进入 TTS。
- **INV-7（错误信封）**：所有可恢复失败 MUST 返回 `{code,message,retryable,request_id}`；MUST NOT 静默吞错。
- **INV-8（本地安全）**：BFF MUST 绑定 127.0.0.1；MUST 校验 Origin；MUST 使用 per-run token；MUST 限制上传类型/大小；HTML MUST sanitize。
- **INV-9（检索校准）**：相似度阈值 MUST 经过 5/5/5 标注集校准并存档 `{model,dim,threshold,labels_hash}`；模型/chunker 变化 MUST 重新校准。
- **INV-10（延迟测量）**：延迟 MUST 用感知时间戳（rAF paint、音频输出）测量；MUST 断言事件顺序；MUST NOT 用纯代码时间宣称 p50。

## 3. Offline knowledge preparation

在线链路之前必须先有知识面；否则"向量检索"没有数据来源。

### 3.1 Materials ingest

- 格式：`.md` / `.html`，单文件 ≤5MB。
- HTML：sanitize（去 script/事件属性），只抽正文；解析期间 MUST NOT 远程抓取。
- 编码：检测 UTF-8 BOM / UTF-8 / GBK，统一转 UTF-8。
- `canonicalize(text)`：Unicode NFC、CRLF→LF、去行尾空白、3+ 连续空行折叠为 2。
- 分块：按标题/段落切，500-800 token，15% overlap；`heading_path` 保留。
- Chunk ID：内容哈希，包含 `material_id + heading_path + canonical_text + chunker_version + normalization_version`；同一文本重切 ID 不变，文本改则换 ID。
- 去重：上传内容哈希相同 → `409 MATERIAL_DUPLICATE {existing_id, link}`；不产生第二份 material。
- Embedding：默认 bge-m3 via Ollama（1024 维）；MiMo embedding 或 Transformers.js 为 fallback。
- 状态：`materials.status ∈ {pending, ready, failed}`；embedding 在事务外完成，随后一个同步事务写 material + chunks + embeddings。
- 重摄入：unchanged chunk ID 不变；changed chunk ID 变化；旧 chunk 引用的节点映射标 stale，不静默改指向。

### 3.2 Concept map

- `concept-map.yaml` 是人工 syllabus：`id/title/summary/prerequisites`；BFF 不重写该文件，注释保留。
- SQLite `node_state` 存 `material_chunks_json/mastery/revision`；`mastery_events` 存历史。
- 校验：ID 唯一、prerequisite 存在、无环、mastery 0-5、chunk ID 存在；错误带行号。
- 映射：入库后按节点 `title + summary` 与 chunk embedding 相似度给 top-8 候选；用户确认后写 `node_state`；PATCH 走 `If-Match: <revision>`，冲突 409。

### 3.3 Quiz cache

- 每个节点/chunk 集可预生成 5 题并缓存；chunk 集变化或 `chunker_version` 变化时失效。
- 预生成不是硬依赖：生成失败时仍可在会话中现场生成；但现场生成 MUST 走 §10 的校验。

## 4. Online interaction pipeline

### 4.1 Stage chain

```
Mic → client VAD → PCM/WS → server VAD → ASR (partial/final) → endpoint
→ retrieval (node → global) → coverage gate → LLM
→ display/speech split → clause splitter → TTS stream
→ audio queue / lip sync → frontend events
```

关键顺序（不可交换）：

1. **材料检索 MUST 在生成之前**；v3 不做联网搜索。
2. **端点 MUST 由服务端判定**；客户端 VAD 只做提示。
3. **前端事件流 MUST 从 speech_start 开始**，不能只在最终结果时更新。
4. **TTS MUST 从第一个完整子句开始流式合成**，不能等整段回答完成。

### 4.2 Session lifecycle

- 用户点击一次「开始对话」→ `session_start`；麦克风保持采集。
- 一次会话 = 多个 turn；每个 turn 由 VAD 端点自动切分。
- 结束条件：用户再次点击；或 `listening` 状态连续 3-5 分钟无人声（默认 3 分钟，可配置）。
- 结束动作：关闭麦克风、关闭 WS、写 `ended_reason`、UI 回 `idle`。
- 文本模式：`session_start.mode = "text"`；客户端发 `text_turn`；服务端回 `llm_delta` / `turn_done`；**不进入** ASR/TTS，不进入 listening/user_speaking/endpointing。

### 4.3 VAD and endpoint contract

**客户端 VAD**：

- 20ms 帧；pre-roll 200-300ms；输出 `speech_start` / `speech_end` 提示。
- 只驱动 UI 动效和会话状态展示；不作为最终端点依据。
- 最短语音 300ms 在客户端先过滤，避免短噪声触发。
- 采集约束：16kHz 单声道；`echoCancellation: false`（v3 不做 AEC）、`noiseSuppression` 可选、`channelCount: 1`；MediaStream 在会话期间保持开启。

**服务端 VAD + 端点**：

- 服务端在收到的 PCM 上独立跑 VAD；以服务端 `speech_end` 为端点计时起点。服务端 VAD 可用能量门或 Silero，Day 0 选型；但 MUST 独立于客户端提示。
- 基准：最后一段人声后 **600ms** 静音 → 确认端点。
- 轻量语义延长：若最新 partial 以未完成表达结尾（`因为/然后/就是/所以/但是/如果/比如/也就是/我想/那个/这个/呃/嗯…`），静音阈值延长到 **800-1000ms**。
- 用户在延长窗口内重新开口 → 取消端点，继续同一 utterance。
- 最短语音 300ms；最长语音 60s 强制端点。
- 端点后最多等 **2s** 让 ASR final 到达；若仍未到达，继续按 §8 的 ASR 超时策略等待（10s、1 次重试），最终仍无 final 才返回 `ENDPOINT_TIMEOUT`（可用已有 partial 兜底）。
- 空 ASR → `ASR_EMPTY`，不回 LLM，提示"没听清"并继续 listening。
- 语义判停 MUST 在本地完成；MUST NOT 在端点热路径调用云端 LLM。

### 4.4 Half-duplex playback gating

```
tts_start  → 客户端停止发送 PCM（MediaStream 可保持开启，但丢帧）
           → 服务端忽略该窗口内的 VAD/ASR
音频播放中  → 不产生新 turn；用户说话被丢弃
turn_done  → 服务端等待 150-250ms 尾音排空
relisten   → 客户端恢复 PCM + VAD，自动回到 listening
```

- v3 MUST NOT 做 AEC；MUST NOT 做语音打断。
- v3 MUST NOT 提供 turn 级中断；结束会话只能用会话控制。
- UI 在播放期间 MUST 显示"爱丽丝正在说"；用户说话被丢弃是已声明的取舍。
- 客户端 MUST 在 `tts_start` 与 `relisten` 时清空 pre-roll 缓冲，避免把被门控的音频或尾音重放进下一轮。
- 门控窗口以服务端 `tts_start` / `relisten` 为准；客户端不得只依赖本地定时器。

### 4.5 Intent routing

服务端在 ASR final 后做确定性路由，不调用 Agent、不调用 tool：

- `explain`：材料讲解 / 追问。
- `quiz`：用户说"考考我/出题/测验"或点击测验入口。
- `chat`：普通闲聊/通用知识。
- `meta`：学习计划、概念地图、掌握度。

路由结果进入对应 prompt 和检索策略；不确定时只问一个澄清问题，回答后继续 listening。quiz 面板状态独立，不阻塞语音循环。

## 5. Data model

在 v2.6 表结构基础上做增量修改；以下为完整 v3 目标结构（未列出的 v2.6 表保持原样）。

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  material_id TEXT,
  node_id TEXT,
  mode TEXT NOT NULL DEFAULT 'continuous' CHECK (mode IN ('continuous','text')),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  ended_reason TEXT CHECK (ended_reason IN ('user','silence_timeout','error')),
  status TEXT NOT NULL CHECK (status IN ('active','ended','aborted'))
);

CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  text TEXT NOT NULL,
  citations_json TEXT,             -- assistant only: [{chunk_id,heading,quote}]
  query TEXT,
  retrieved_chunk_ids_json TEXT,
  token_count INTEGER,
  end_reason TEXT CHECK (end_reason IN ('vad_silence','max_duration','session_end','error')),
  vad_started_at TEXT,
  vad_ended_at TEXT,
  status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('active','done','aborted')),
  created_at TEXT NOT NULL
);

CREATE INDEX idx_turns_session ON turns(session_id);
```

其余表（`materials`、`chunks`、`quiz_sessions`、`quiz_attempts`、`latency_events`、`mastery_events`、`chunk_embeddings`、`node_state`、`schema_version`）沿用 v2.6 §2 的定义，不做破坏性修改。

**迁移规则**：

- 新列 MUST 有默认值或允许 NULL；MUST NOT 重写既有行。
- `schema_version` MUST 递增；迁移 MUST 可回滚到 v2.6 结构（保留旧路径）。
- `turns.end_reason` 对 assistant turn 为 NULL；对 user turn 记录端点原因。
- `asr_empty` 不写 turn（没有有效用户文本）；`abort` 由 `session_end` 表示，并通过 `turns.status='aborted'` 标记。
- `latency_events.event` 新增：`vad_speech_start`、`vad_speech_end`、`endpoint_final`、`playback_end`、`relisten`、`gating_start`、`gating_end`。

## 6. API and transport

### 6.1 WebSocket `/ws/session`

一条持久连接承载一个会话；鉴权在 upgrade 时完成（per-run token + Origin allowlist）。

- 客户端 MUST 先调用 `POST /api/sessions` 创建 session，再打开 `/ws/session`；WS MUST NOT 自行创建 session。
- Auth 方式：`Sec-WebSocket-Protocol: gstack-token.<token>` 或 `?token=`；Origin allowlist 见 §12。

客户端 → 服务端：

```json
{"type":"session_start","mode":"continuous","session_id":"s_...","node_id":"agent-loop","material_id":"m_...","audio":{"format":"pcm16","sample_rate":16000,"channels":1}}
{"type":"text_turn","text":"..."}
{"type":"speech_start"}
{"type":"speech_end"}
{"type":"session_end","reason":"user"}
```

然后二进制 PCM16 帧（`continuous` 模式下 listening/user_speaking/endpointing 期间持续发送；`speaking` 期间停止）。

服务端 → 客户端：

```json
{"type":"session_ack","session_id":"s_..."}
{"type":"asr_partial","text":"..."}
{"type":"asr_final","turn_id":"t_...","text":"..."}
{"type":"llm_delta","text":"..."}
{"type":"tts_start","format":"pcm16","sample_rate":24000}
{"type":"turn_done","turn_id":"t_...","display_text":"...","speech":"...","citations":[...],"warnings":[...]}
{"type":"relisten","turn_id":"t_..."}
{"type":"session_closed","reason":"user|silence_timeout|error"}
{"type":"error","code":"...","message":"...","retryable":true,"request_id":"..."}
```

规则：

- `turn_id` MUST 在端点确认时分配，不在点击时分配。
- `turn_done` MUST 在最后一个音频帧之后、TTS 队列排空之后发送。
- 音频帧 MUST 在 `tts_start` 之后、`turn_done` 之前发送。
- `speaking` 窗口内的客户端音频 MUST 被服务端忽略；不产生 ASR/turn。
- `session_closed` 之后 MUST NOT 再发送任何 turn 事件。
- 断线重连：客户端带 `session_id` 重连；服务端恢复最近 12 轮和 quiz 状态；重复 `turn_id` MUST 幂等。
- ASR adapter MUST accept PCM16 16k mono；如果 provider 只收 WAV，BFF 负责封装。
- TTS adapter MUST 把 provider 输出（MP3/Opus/PCM）统一成 PCM16 24k mono；`tts_start.format` / `sample_rate` MUST 与实际音频帧一致。

### 6.2 REST routes

沿用 v2.6 §3：

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/sessions` | 创建会话（body: `mode` / `node_id` / `material_id`），返回 session id |
| POST | `/api/materials` | md/html 上传 |
| GET | `/api/materials` | 列表 + 状态 |
| DELETE | `/api/materials/:id` | 硬删除 + 级联 chunks/embeddings；节点映射 stale |
| POST | `/api/materials/:id/reingest` | 重解析、重分块、stale |
| GET | `/api/concept-map` | 合并 YAML + SQLite 状态 |
| PATCH | `/api/concept-map/nodes/:id` | mastery/material_chunks；CAS revision |
| POST | `/api/concept-map/validate` | schema + graph 校验 |
| POST | `/api/quiz/sessions` | 开始 5 题 |
| POST | `/api/quiz/sessions/:id/answer` | 提交一题，返回 score/feedback |
| GET | `/api/quiz/sessions/:id` | quiz 状态（不含 answer key） |
| POST | `/api/quiz/sessions/:id/complete` | 完成 + 小结 |
| GET | `/api/sessions/:id` | 恢复 turns + quiz 状态 |

- `POST /api/sessions` 是唯一的 session 创建入口；`/ws/session` 必须带已存在的 `session_id`，不得自行创建。

### 6.3 Error envelope and codes

所有 REST/WS 错误统一：

```json
{"code":"TTS_TIMEOUT","message":"语音合成超时，请重试","retryable":true,"request_id":"..."}
```

代码集合：`ASR_TIMEOUT`、`ASR_EMPTY`、`LLM_TIMEOUT`、`TTS_TIMEOUT`、`SCORE_TIMEOUT`、`SCORE_UNAVAILABLE`、`QUIZ_GENERATION_FAILED`、`MAPPING_STALE`、`YAML_INVALID`、`MIC_DENIED`、`UPLOAD_TOO_LARGE`、`UPLOAD_TYPE`、`MATERIAL_DUPLICATE`、`PROVIDER_ERROR`、`ENDPOINT_TIMEOUT`、`WS_RECONNECT_FAILED`。

`session_closed` 不是错误；它只带 `reason`。静音超时是 `session_closed(reason=silence_timeout)`，不是 `SESSION_TIMEOUT` 错误。

### 6.4 Public vs internal questions

沿用 v2.6：客户端只拿 `QuestionPublic = {id,index,type,question}`；`answer_key/rubric/source_chunk_ids` 在答题前 MUST NOT 下发；评分后只回 `missing_points` 和 `feedback`。

## 7. Client state machine

### 7.1 States

`idle`、`listening`、`user_speaking`、`endpointing`、`thinking`、`speaking`、`error`。

quiz 面板另有 `answering → scoring → feedback` 子状态，独立于语音状态机。

### 7.2 Transitions

| From | Event | To | Side effects（按顺序） |
|---|---|---|---|
| `idle` | `SESSION_START` | `listening` | openMic → connectWs → showListening |
| `listening` | `VAD_SPEECH_START` | `user_speaking` | showReaction（≤300ms） |
| `user_speaking` | `VAD_SPEECH_END` | `endpointing` | showEndpointPending（服务端计时） |
| `endpointing` | `VAD_SPEECH_START` | `user_speaking` | cancelPendingEndpoint（客户端提示；服务端权威） |
| `endpointing` | `ENDPOINT_CONFIRMED` | `thinking` | onAsrFinal → startRetrievalLlm |
| `endpointing` | `ASR_EMPTY` | `listening` | toast("没听清") → rearm |
| `thinking` | `LLM_FIRST_TOKEN` | `speaking` | startTts |
| `speaking` | `TTS_FIRST_AUDIO` | `speaking` | startPlayback → startLipSync |
| `speaking` | `AUDIO_END` | `listening` | stopPlayback → drain(150-250ms) → relisten → resumePcm |
| `speaking` | `VAD_SPEECH_START` | `speaking` | ignore（gated，不产生 turn） |
| `listening` | `SILENCE_TIMEOUT` | `idle` | closeMic → closeWs |
| `any` | `SESSION_END` | `idle` | abortInFlight → closeMic → closeWs |
| `any` | `ERROR` | `error` | showError |
| `error` | `RESET` | `idle` | clearError |
| `idle` | `TEXT_TURN` | `thinking` | sendTextTurn（text 模式） |
| `thinking` | `TURN_DONE` | `idle` | text 模式结束本轮（session 仍 active） |

规则：

- reducer MUST 是纯函数：`reduce(state, event) -> {state, effects[]}`；effects 由 effect 层执行。
- `speaking + MIC_START`/`VAD_SPEECH_START` MUST NOT 进入 listening；v3 没有语音打断。
- `AUDIO_END` MUST 回到 `listening`，不是 `idle`；只有会话结束回 `idle`。
- `listening` 是持续态，跨多个 turn 保持。
- text 模式只使用 `thinking`/`error`/`idle`；不进入 VAD 状态。
- 客户端 endpoint timer 只是 UI 提示；服务端的 600ms 计时与 ASR final 是权威。

## 8. Latency and perception

| 指标 | 目标 | 说明 |
|---|---:|---|
| first_visible_reaction | ≤300ms | VAD speech_start → 前端动效 |
| endpoint | p50 ≤700ms / p95 ≤1000ms | 从 VAD speech_end 起算 |
| ASR final | ≤350ms | 从 VAD speech_end 起算；预期在 600ms 静音窗口内完成，不额外相加 |
| Retrieval warm | ≤150ms | 冷启动 ≤2s，显示"准备中" |
| LLM first token | ≤450ms | grounded prompt 3-5k token |
| TTS first audio | ≤350ms | 第一个完整子句 |
| Playback/network | ≤100ms | 本地 |
| **first_audio** | **p50 ≤2.0s / p95 ≤2.5s** | 从 VAD speech_end 起算；常听模式的新 SLO |
| relisten | ≤100ms | TTS 尾音排空后恢复监听 |

**预算口径**：600ms 静音 + 100ms 端点确认 + 150ms 检索 + 450ms LLM 首 token + 350ms TTS 首音 + 100ms 播放 = 1.75s；ASR final 预期在 600ms 静音窗口内完成，不额外相加。2.0s 目标留 250ms 余量；如果 ASR final 晚于端点，按实际迟到时间加上，最多 2s。

测量规则：

- `first_visible_reaction` 用 rAF + paint marker；`first_audio` 用第一个可听音频帧，不是 TTS chunk 到达。
- `endpoint` 用服务端 `vad_speech_end` → 端点确认；`relisten` 用 `turn_done` + drain → 客户端恢复采集。
- 20 轮真实运行，报告 p50/p95；冷/热分开；断言事件顺序，不只 wall-clock。
- 若 p50 超过 2.0s：先把静音 600ms 调到 500ms 做 A/B，再考虑 ASR partial 投机生成；不得静默宣称 1.5s。

**Failure policy**：沿用 v2.6（ASR 10s/1 次重试，LLM 30s/1 次，TTS 10s/1 次，scorer 8s/0 次）；新增 `ENDPOINT_TIMEOUT` 走 ASR 重试/错误横幅。

## 9. Retrieval and grounding

沿用 v2.6 §7，v3 明确以下锁定点：

- **VectorStore 接口**：`upsert(chunks)`、`search(queryEmbedding, {nodeChunkIds?, topK, threshold})`；v1 默认对 `chunk_embeddings` 做精确 cosine（20-50 chunks，<1ms）；sqlite-vec 是可选 adapter。
- **检索顺序**：节点 chunk → 本次会话材料全局 → 覆盖率门；top-k=6；tie-break by `chunk_id` ascending。
- **阈值**：5/5/5 标注集（材料内/材料外/部分覆盖）+ hard negatives；按 max F1 或 negatives 95th percentile 选点；存储 `{model,dim,threshold,calibrated_at,labels_hash}`。
- **覆盖率分支**：full → 回答 + 引用；partial → 不声称"拆开" 的旧规则保留，v3 仍让用户缩小问题；zero → "这份资料没讲" + 通用知识（标注）或换材料/节点。
- **追问**：query = 上一轮用户问题 + 上一轮回答 + 当前追问；继承上一轮 chunk；"为什么？" MUST NOT 按字面检索。
- **引用**：assistant `citations_json` 必须来自实际检索结果；`speech` 不含 citation/chunk ID。
- **联网搜索**：v3 MUST NOT 调用。web search 是 v4 的 coverage-gate 兜底工具（见 §15.3）。

## 10. Quiz, scoring, mastery

沿用 v2.6 §6，并锁定连续语音下的接入方式：

- 每次学习 5 题：2 recall + 2 explain + 1 apply；每题 `answer_key` 的 `quote` MUST 是 source chunk 原文子串；JSON schema 校验；失败重生成一次，仍失败 `QUIZ_GENERATION_FAILED`，不得编题。
- 评分 MUST 用 DeepSeek Flash；MUST NOT 回退 MiMo；输入是题目 + 用户回答 + source chunks + answer_key + anchors；输出 `{score, missing_points, feedback}`；8s 总预算，无自动重试；失败 `SCORE_UNAVAILABLE`，不写 attempt，允许重答。
- 已评分 attempt 不可变；重复提交 409。
- mastery MUST 由用户手动标；quiz 分数只作参考，不自动改 mastery。
- 连续语音接入：
  - 讲完一段后，助手可以问"要不要做 5 道题？"；用户说"考考我/出题"也可进入。
  - 5 题可预生成/缓存；quiz 面板 `answering → scoring → feedback` 独立，不阻塞语音循环。
  - 用户可用语音或文字回答；语音回答复用 ASR，评分期间显示"评分中"。
- Eval：10-20 个标注用例，exact/within-1 一致率 ≥80%；persona 5-10 个"12 岁表弟"用例。

## 11. Concept map and mastery storage

沿用 v2.6 §8：

- `concept-map.yaml` 是 syllabus（id/title/summary/prerequisites）；BFF 不重写，注释保留。
- SQLite `node_state`（material_chunks_json/mastery/revision）+ `mastery_events`（历史）。
- `PATCH` 必须带 `If-Match: <revision>`；冲突 409 返回当前状态。
- 每次请求读取 YAML，带 mtime 缓存（≤1MB）；无效 YAML 保留 last valid + `YAML_INVALID` 警告。
- 图校验：唯一 ID、prerequisite 存在、无环、mastery 0-5、chunk ID 格式/存在；空候选返回"没有符合条件的下一个节点，你来选"+ 建议。
- `npm run backup` 备份 `data/app.db` + `concept-map.yaml`；`npm run reset` 需确认。

## 12. Security and failure handling

安全沿用 v2.6 §3：

- Origin allowlist：`http://127.0.0.1:<port>`、`http://localhost:<port>`；其他拒绝。
- per-run 随机 token；`/api` 与 WS upgrade 都校验；401/403。
- 上传：`.md`/`.html` only，≤5MB；HTML sanitize；预览来自 sanitized DOM；不远程抓取。
- CORS deny by default；不允许 `*`。
- 日志只记延迟/错误码/请求 ID，不记材料正文、不记音频。
- 密钥只在服务端 `.env`；客户端 bundle 不得含 key。

降级矩阵：

| 缺失/失败 | 行为 |
|---|---|
| LLM key | 应用启动；chat/quiz 禁用并显示 setup error |
| TTS key | 只显示字幕，不播放语音 |
| ASR key | 文本模式 |
| VRM | 占位头像 |
| embedding | 应用启动；"向量检索不可用"徽章；只保留通用聊天 |
| 麦克风拒绝 | `MIC_DENIED` + 文本模式 |
| WS 断线 | 带 session_id 重连；恢复最近 12 轮；失败 `WS_RECONNECT_FAILED` |
| 静音超时 | `session_closed(reason=silence_timeout)`，不是错误 |
| 网络/代理不可达 | `PROVIDER_ERROR`；可重试；不编造答案；文本模式仍受 LLM 可达性限制 |

### 12.5 Local setup, hardware baseline, and provider readiness

**Hardware baseline（v3 验收）**

| 项 | 最低 | 推荐 | 本机实测 |
|---|---|---|---|
| CPU | 4 核 | 8 核+ | i5-13500H，12C/16T ✅ |
| RAM | 8GB | 16GB | 16GB ✅ |
| GPU | WebGL2 | 独显可选 | Intel Iris Xe（无 NVIDIA/CUDA）✅ |
| 磁盘 | 2GB 空闲 | 10GB | F: 191GB 空闲 ✅ |
| OS | Windows 11 x64 | Windows 11 | Windows 11 家庭版 10.0.26300 ✅ |
| 浏览器 | Edge/Chrome 当前版 | Edge/Chrome 当前版 | Edge 已安装 ✅ |
| 麦克风 | 语音模式必需 | 耳机+麦克风 | 需自检 |

**结论**：本机满足 v3 运行基线。没有 NVIDIA 不是阻塞项——v3 的 LLM/ASR/TTS 默认走云端；bge-m3 在 CPU 上做 20-50 个 chunk 的 embedding 足够；本地 faster-whisper 只能作为 `small`/`base` int8 兜底，不能承诺大模型实时。16GB RAM 够用但不算宽裕：同时开 Edge + Ollama + 开发服务器 + Playwright 时，建议 `OLLAMA_MAX_LOADED_MODELS=1`、`OLLAMA_NUM_PARALLEL=1`，并关闭不用的重型应用。

**Runtime 与安装**

- Node MUST `>=22`（本机 24.21.0 ✅）；`package.json` MUST 增加 `engines.node`。
- `better-sqlite3` 13.x 支持 Node `>=22`（npm registry 已确认）；Windows 需要预编译二进制或 VS Build Tools。
- `Ollama` + `bge-m3` 是默认 embedding 路径；本机未安装，需要 `winget install Ollama.Ollama` 后 `ollama pull bge-m3`。
- `ffmpeg` 可选：v3 用 AudioWorklet PCM16，不经过 MediaRecorder；只有走 webm/opus 转换时才需要。本机未安装。
- 可选 `faster-whisper`：本机 Python 3.13.17，CTranslate2 可能没有 3.13 wheel；如需本地 ASR，建议用 Python 3.11/3.12 的独立 venv。
- Playwright Chromium 约 300MB；F: 空间充足。

**Provider readiness（`.env.example` 必须列出）**

| Provider | 建议 env key | 用途 | 本机当前 |
|---|---|---|---|
| MiMo LLM | `MIMO_API_KEY` / `MIMO_BASE_URL` / `MIMO_CHAT_MODEL` | 讲解、chat、出题 | 缺失 |
| MiMo ASR | `MIMO_ASR_KEY` / `MIMO_ASR_ENDPOINT` / `MIMO_ASR_MODEL` | 语音转写 | 缺失 |
| Breezeblue TTS | `BREEZE_API_KEY` / `BREEZE_VOICE_ID` | 语音输出 | **已配置** |
| DeepSeek Flash | `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL` | 测验评分 | 缺失 |
| Embedding | `OLLAMA_HOST` / `EMBEDDING_MODEL=bge-m3` / `EMBEDDING_DIM=1024` | 向量检索 | Ollama 未安装 |
| VRM | `public/assets/avatar.vrm` | 头像 | 已存在（17MB） |

缺任何一项都按 §12 降级，不崩：缺 LLM → chat/quiz 禁用；缺 TTS → 字幕；缺 ASR → 文本模式；缺 embedding → 只保留通用聊天；缺 VRM → 占位头像。**要跑完整学习闭环，至少需要 MiMo LLM + MiMo ASR + DeepSeek + embedding。**

**Setup / doctor**

```bash
npm install
npm run setup     # data/、.env.example、占位 VRM、samples/
npm run doctor    # Node/arch、better-sqlite3、Ollama/bge-m3、ffmpeg、provider keys、VRM、端口、路径空格、WebGL2
npm run dev
```

- `npm run backup` 备份 `data/app.db` + `concept-map.yaml`；`npm run reset` 需确认。
- 代理：BFF MUST 支持 `HTTPS_PROXY` / `HTTP_PROXY`（Node fetch 默认不读；用 undici `ProxyAgent`），或明确只支持直连；`doctor` MUST 检查 provider 可达性。
- Windows 常见问题：better-sqlite3 构建工具、x64 Node、OneDrive 锁文件、端口冲突、麦克风权限、代理未启动。
- 当前前端基线：`npm run build` 通过（2026-12-08，bundle 988KB / gzip 258KB；three.js 较大但本地应用可接受），`public/assets/avatar.vrm` 17MB 已就位。

## 13. Evaluation model

### 13.1 学习考评（产品内）

讲解 → 5 题 → 语音/文字回答 → DeepSeek Flash 独立评分 → `missing_points` + `feedback` → 下一题 → 小结。mastery 手动。见 §10。

### 13.2 系统评测（离线）

| 维度 | 数据集/方法 | 通过标准 |
|---|---|---|
| 检索 | 5 材料内 + 5 材料外 + 5 部分 + hard negatives | 阈值可复现；F1 记录 |
| 评分 | 10-20 个标注答案 | exact/within-1 ≥80% |
| Persona | 5-10 个 12 岁表弟用例 | 类比、无未解释术语、产品视角、一个追问 |
| 语音端点 | 20 条真实/录制语音 | 误切率 <5%；无吞首字 |
| 门控 | 扬声器外放 10 轮 | 无自触发；无重复 turn |
| 延迟 | 20 轮真实运行 | first_audio p50 ≤2.0s / p95 ≤2.5s；first_reaction ≤300ms |
| 降级 | 缺 key/mic 拒绝/ASR 空/TTS 超时 | 不崩、有可见提示、可恢复 |
| 安全 | 跨域、无 token、超大上传、脚本 HTML | 403/401/413/415 + 无脚本 |

### 13.3 CI 规则

- Vitest（unit/integration）+ React Testing Library（UI）+ Playwright（E2E）。
- Fastify `inject` + in-memory SQLite；provider 用录制 fixture；CI 不调用真实 provider。
- 语音用 fake mic + 录制 PCM；VAD/端点用 fake clock；事件顺序断言。
- 不把 fixture 的 p50 当真实 SLO；真实延迟单独在验收脚本里测。

**v2.6 test plan delta**：退役 A1/A2/A6/A13/A14/A16/I3；改写 C1/C2/C10/I5；新增 A18-A29、C11-C12、I9-I11（连续会话、VAD、端点、门控、relisten、重连、延迟）。实现前 MUST 更新 `test/test-plan-v2.6.md` 或新增 `test/test-plan-v3.md`。

### 13.4 Eval 数据集

`eval/quiz-cases.json`、`eval/retrieval-labels.json`、`eval/voice-endpoint-cases.json`、`eval/persona-cases.json`。每个 case MUST 有输入、期望、断言。

## 14. Acceptance criteria

- **AC-1 连续会话**：一次点击后连续 10 轮问答，中途不需要再点按钮。
- **AC-2 无自触发**：扬声器外放 10 轮，TTS 不触发 ASR/turn；无重复回答。
- **AC-3 端点质量**：20 条语音误切率 <5%；未完成表达不被提前切断；无吞首字。
- **AC-4 首帧反应**：VAD speech_start → 可见"在听"动效 ≤300ms。
- **AC-5 首音延迟**：first_audio p50 ≤2.0s / p95 ≤2.5s（从 VAD speech_end 起算）。
- **AC-6 续听**：TTS 结束 + drain 后 ≤100ms 恢复 listening。
- **AC-7 端点边界**：<300ms 丢弃；60s 强制端点；ASR 空不调用 LLM。
- **AC-8 兜底**：麦克风拒绝 → 文本模式；缺 TTS → 字幕；缺 ASR → 文本。
- **AC-9 检索诚实**：5/5/5 通过；材料内回答带引用；材料外明确说"没讲"；无假引用。
- **AC-10 学习闭环**：5 题、2/2/1、评分一致率 ≥80%、persona 用例通过、mastery 手动。
- **AC-11 安全/降级**：Origin/token/上传/sanitize 用例通过；缺 key 不崩。
- **AC-12 无回归**：v2.6 的 session/turn/quiz/retrieval/concept-map/security 测试全部通过（PTT 专属用例除外）。

## 15. Implementation plan and boundaries

### 15.1 Milestones

| 里程碑 | 内容 | 验证 |
|---|---|---|
| **M0 Day 0** | Provider 合同：MiMo LLM/ASR、Breezeblue TTS、DeepSeek Flash、bge-m3、VAD、VRM | 记录 model ID/endpoint/auth/p50；`docs/day0-contracts.md` |
| **M1 Scaffold + DB** | 单进程 Fastify + Vite、SQLite 迁移、session/turn、文本模式 | `npm run dev`；迁移/CRUD 测试 |
| **M2 Knowledge** | 材料入库、chunk/embedding、概念地图、检索/校准 | D/E/F 测试；5/5/5 |
| **M3 Learning loop** | 5 题、answer_key、DeepSeek 评分、反馈、mastery | G 测试；eval ≥80% |
| **M4 Continuous voice** | VAD、端点、持久 WS、半双工门控、自动续听 | `add-continuous-voice-input` tasks |
| **M5 Acceptance** | 10 轮连续、延迟报告、安全/降级、60s 录屏 | AC-1..AC-12 |

### 15.2 Task source

- 输入层详细任务：`openspec/changes/add-continuous-voice-input/tasks.md`（6 组、16 项，每项带验证方式）。
- 其余任务：v2.6 §11 的 T1-T13（T8 语音任务由本 change 的 M4 替换）。
- 实施顺序 MUST 先满足 M1/M2/M3 的前置，再做 M4；M4 依赖 session/turn 表、文本模式、检索/LLM 管线已存在。
- **当前仓库状态**：只有前端 POC（VRM/表情/麦克风占位）；BFF、SQLite、测试、doctor/setup 尚未落地。`tasks.md` 1.1 是硬前置——先完成 M1-M3，再开始 M4。

### 15.3 v4 candidates（不在 v3 实现）

| 候选 | 挂载位置 | 前置条件 |
|---|---|---|
| 联网搜索 | coverage gate 之后，仅在 zero coverage / 用户明确要求时 | URL 引用、缓存、超时、提示注入防护 |
| Agent 编排 | ASR final 后的 router；工具：retrieve/search/quiz | 步数上限、工具超时、trace、评测 |
| 语音打断 + AEC | §4 输入层 | 回声控制、半双工/全双工切换、延迟重定标 |
| 桌面壳 M2 | 进程外壳 | Tauri/Electron spike、透明窗口、麦克风权限 |
| 多文档库/长期记忆/多 Agent | 检索/记忆层 | 独立 spec + 评测 |

## 16. Day 0 verification and open items

MUST 在实现前记录：

1. **MiMo ASR**：是否支持流式 partial / endpoint 信号；不支持则 faster-whisper/FunASR 流式，仍不支持则 final-only，并按 §4.3 退回纯静音端点。
2. **VAD 选型**：WebRTC VAD vs Silero WASM；包体积、误触发率、浏览器兼容性。
3. **TTS 首音**：Breezeblue HTTP streaming / realtime WS；逐子句 first audio p50。
4. **Embedding**：Ollama bge-m3 维度/可用性；fallback 顺序。
5. **门控实测**：扬声器外放下的尾音泄漏；drain 150/200/250ms 三档 A/B。
6. **VAD 与 ASR 端点差异**：客户端提示 vs 服务端判定；以服务端为准。
7. **持久 WS 重连**：标签页休眠、代理断线、设备切换。
8. **静音超时**：默认 3 分钟还是 5 分钟；做成配置。
9. **VRM/渲染**：`public/assets/avatar.vrm` 加载、口型/表情/眨眼基线。
10. **SQLite**：better-sqlite3 在 Windows/Node x64 下加载；`data/` 路径含空格。
11. **Node/better-sqlite3**：Node 24.21 + better-sqlite3 13.x（要求 Node >=22）；`package.json` 加 `engines.node`。
12. **Ollama/bge-m3**：本机未安装；`winget install Ollama.Ollama` 后 `ollama pull bge-m3`；记录 CPU 上 query embedding 的 p50。
13. **ffmpeg / faster-whisper**：ffmpeg 可选（PCM 路径不需要）；Python 3.13 可能缺 CTranslate2 wheel，必要时用 3.11/3.12 venv 或只用云端 ASR。
14. **浏览器**：Edge 当前版 WebGL2 + AudioWorklet + getUserMedia；v3 不支持 Safari/Firefox。
15. **代理**：cloud provider 可达性；BFF 支持 `HTTPS_PROXY` / `HTTP_PROXY`；`doctor` 检查。
16. **本机基线**：i5-13500H / 16GB / Intel Iris Xe / F: 191GB 空闲；满足基线；无 NVIDIA 时只用云端 LLM/ASR/TTS。

## 17. Change control

- 本文档 LOCKED；任何改动 MUST 走新的 OpenSpec change 或 addendum，并在 change 中说明影响的章节/不变量/验收项。
- 归档 `add-continuous-voice-input` 后，`voice-input` 主 spec 写入 `openspec/specs/voice-input/spec.md`；本文档 §4-§8 与该 spec 保持一致。
- v2.6 仅作历史参考；若实现与 v2.6 冲突，以本文档为准。
