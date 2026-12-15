# Alice Learning Assistant · 爱丽丝 AI 学习搭子

一个本地运行的全栈 AI 学习搭子：**真实知识库 RAG + 学习目标与计划 + 深度测验/快速陪练 + 3D VRM 数字人 + 连续语音 + 待机主动性**。

不是简单的聊天壳：知识库检索、出题、评分、学习进度、目标和计划都由程序状态机掌握，模型只在受限边界内工作。

> 当前版本：**v0.1.0 MVP** — 学习闭环已打通，58 个自动化测试通过。  
> 设计过程、验收记录与交接文档见 [`docs/`](docs/README.md)。

---

## 功能概览

### 知识库与 RAG v3
- 支持 Markdown / TXT / HTML / PPTX / PDF 文本层入库
- 章节父子索引 + chunk 切分（500–800 token，带 overlap）+ 文档版本 / 软删除 / 重入库
- 本地 Ollama `bge-m3` 1024 维向量
- 混合检索：dense 向量 + SQLite FTS5 bigram 词法召回 + RRF 融合
- 本地 ONNX BGE cross-encoder rerank
- coverage 校准（`full / partial / zero`）与引用校验（quote 必须是原文子串）
- 独立材料管理页 `/library`：上传、拖拽、筛选、角色管理、检索预览

### 回答策略与运行稳定性
- 路由区分：教学 / 检查 / 测验 / 面试 / 复习 / 计划 / 命令 / 闲聊
- 材料优先；材料没覆盖时使用通用知识并显式标注；支持严格材料模式
- 有界工具循环 Harness + 程序先检索优化
- 结构化 JSON 输出校验 + 失败修复 + 确定性兜底
- SSE 流式事件（`start / progress / delta / done`）与 `Idempotency-Key` 幂等重放
- 所有回合、工具调用、事件、引用与评测结果落 SQLite

### 学习目标与计划闭环
- 全局唯一 active 主目标 `learning_goals`，换目标时旧目标归档保留历史
- 对话窗口级 `goal_snapshot`：旧窗口排计划 / 答题 / 检索不会被新目标污染
- 按目标 + 每日时长 + 相关材料 + 目标内错题生成 3 个 7 天计划方案
- 回复 A / B / C 才落库；仅替换同 `goal_id` 下今天及以后 `planned` 项
- “不想做 A”两轮协商：先问原因，再给 1–2 个替代方案，确认后更新
- 3 个方案并行生成（快模型），模型不可用时自动模板兜底

### 测验与评分
- **深度测验**：3–5 个考点清单 → 确认 / 换一批 / 取消 → 5 题、5 种业务题型
  - 概念理解 / 业务运用 / 取舍权衡 / 成本风险 / 验证指标
- **快速陪练**：3 题、3 种不同题型、材料优先；材料无覆盖时允许通识题并标注
- 快速出题拆成 3 个并行单题请求 + 快模型，本机实测约 50s → 16–23s
- DeepSeek 独立评分（与出题模型分离），输出 band / missing_points / feedback
- 题目 stale 检测、答题记录落库、错题回流薄弱点与计划变更建议

### 数字人、语音与待机主动性
- Three.js + `@pixiv/three-vrm` 渲染 VRM 1.0 数字人
- 呼吸、眨眼、口型、眼球跟随、TurnPlan 表情/动作映射
- **按住说话**（push-to-talk）+ **连续听**（本地能量 VAD）
  - 200ms 最短人声、800ms 端点静音、60s 单段上限、噪声校准与双阈值
  - TTS 播放 / 思考 / ASR 期间半双工门控，避免自激
  - 连续语音第一版不做 AEC 与语音打断，保留 PTT 作为兜底
- MiMo ASR + Breezeblue TTS（24kHz 流式），句子级文字/口型同步
- **待机主动性**：空闲 60s 进入 `sleepy`，90s 最多一次主动提醒（今日计划 / 待确认调整 / 薄弱点），可关闭、可忽略、10 分钟冷却

---

## 技术栈

| 层 | 技术 |
|---|---|
| 前端 | React 19、TypeScript 7、Vite 8、Three.js、`@pixiv/three-vrm`、Web Audio |
| 后端 | Node.js 24（ESM）、Fastify 5、`node:sqlite`（SQLite 3）、REST + SSE |
| 知识库 | Markdown / TXT / HTML / PPTX / PDF（`pdfjs-dist`、`node-html-parser`、`jszip`）、Ollama `bge-m3`、SQLite FTS5、RRF、ONNX BGE Reranker |
| 模型 | MiMo v2.6 Flash / Pro（LLM / 出题 / 计划）、DeepSeek Flash（独立评分）、MiMo ASR、Breezeblue TTS |
| 测试 | Node.js 内置测试框架（`node --test`）、检索/评分评估脚本、冒烟脚本 |
| 运行 | 本地单进程 Fastify（默认 `127.0.0.1:8787`），浏览器不持有任何模型 Key |

---

## 架构

```mermaid
flowchart TB
  subgraph Client[浏览器 React 19 + Vite + TypeScript]
    Chat[对话 / 侧栏 / 本轮摘要]
    PlanUI[目标与学习计划]
    LibraryUI["/library 知识库管理"]
    VRM[Three.js + VRM 数字人]
    Voice[PTT + 连续听 VAD + 文字/语音同步]
  end

  BFF["Fastify BFF / REST + SSE<br/>127.0.0.1，不向前端暴露 Key"]

  subgraph Runtime[Agent Runtime]
    Router[路由 + 学习模式状态机]
    Harness[有界工具循环 Harness + Workcard]
    TurnPlan[TurnPlan 表情/动作]
    Fallback[Mock / 模板兜底]
  end

  subgraph Domain[领域服务]
    KB[知识库入库 / 混合检索 / 引用校验]
    Quiz[深度测验 / 快速陪练 / 独立评分]
    Plan[目标归档 / 窗口快照 / 计划方案 / 协商]
    Memory[记忆 / 薄弱点]
    Presence[待机状态机 / 主动提醒 / VAD]
  end

  subgraph Storage[SQLite]
    DB[(conversations / units / turns / messages<br/>learning_goals / study_plan_items<br/>quiz_sessions / questions / attempts<br/>memory / idempotency / KB tables)]
  end

  subgraph Providers[模型与外部能力]
    MiMo[MiMo LLM / ASR]
    DeepSeek[DeepSeek 评分]
    Ollama[Ollama bge-m3]
    Rerank[本地 BGE Reranker]
    TTS[Breezeblue TTS]
  end

  Client --> BFF --> Runtime --> Domain --> Storage
  Domain --> Providers
  Runtime --> TurnPlan --> Client
  KB --> Ollama
  KB --> Rerank
  Quiz --> MiMo
  Quiz --> DeepSeek
  Voice --> MiMo
  VRM --> TTS
```

更详细的架构、数据流、数据表与设计取舍见 [`ARCHITECTURE.md`](ARCHITECTURE.md)。

### 核心数据流

```text
知识问答：问题 → 路由 → 程序检索 / Harness → dense + FTS + RRF + rerank
        → coverage → 材料/通用知识策略 → JSON 回答 → 引用校验 → SSE / 落库

计划生成：窗口目标快照 → 材料 + 目标内错题 → 3 个方案并行生成
        → A/B/C 确认 → 仅替换同 goal_id 的 planned 项

深度测验：开始测验 → 3–5 考点清单 → 确认/换一批 → 5 题（5 题型）
        → 逐题作答 → DeepSeek 评分 → 错题回流 / 计划建议

快速陪练：开始快速陪练 → 3 个并行单题请求（3 种题型）
        → 材料题 / 通识题（标注）→ 同一评分与错题流程

语音：      PTT 或连续听 VAD → /api/asr → alice:voice-text → SSE
        → TTS + VRM 口型/表情（半双工门控）
```

---

## 快速开始

### 环境要求
- Node.js **24+**（使用内置 `node:sqlite` 与 `node --test`）
- Ollama（知识库 embedding 需要 `bge-m3`，1024 维）
- 可选：MiMo API Key（LLM / ASR / 出题 / 计划）、DeepSeek API Key（评分）、Breezeblue TTS 配置

### 安装与运行

```bash
git clone https://github.com/rayna200/alice-learning-assistant.git
cd alice-learning-assistant
npm install
cp .env.example .env
# 编辑 .env，按需填写模型 Key；不填 Key 时可将 LLM_MODE=mock 跑本地模板模式
npm run build
npm run agent
# 打开 http://127.0.0.1:8787/
```

开发模式（后端 8787 + Vite 5173）：

```bash
npm run stack
```

### 无 Key 最小运行
- `.env` 保持 `LLM_MODE=mock` 可启动界面、计划、题库状态与 mock 回答
- 完整真实体验需要配置 MiMo / DeepSeek / Breezeblue，以及本地 Ollama `bge-m3`
- 知识库首次入库/检索会加载本地 embedding 与 reranker 模型，首次启动可能稍慢

### 主要环境变量
见 [`.env.example`](.env.example)，完整变量列表和注释都在其中。不要提交 `.env`。

---

## 测试与脚本

```bash
npm test              # 58 个自动化测试
npm run build         # 生产构建
npm run agent         # 启动 BFF（默认 8787）
npm run stack         # 启动 BFF + Vite 开发服务

npm run eval:retrieval     # 检索评估
npm run calibrate:retrieval # 检索阈值校准
npm run rerank:bench       # reranker 基准
npm run agent:smoke        # Agent smoke
```

### 验证记录（本机实测）

- 自动化测试：**58/58 通过**
- RAG 盲测探针（20 个真实材料问题，DB 副本，`RERANK_ENABLED=false`）：
  - blind-box fallback：**0/20**
  - p50 **5.1s** / p95 **8.3s**
- 出题/评分验收（Qwen3.8-max 裁判）：
  - 10 题题型正确 **9/10**，理解 **10/10**
  - 10 个标准答案总体 band 一致 **9/10**，模型实际答题 **7/8**，跳过 **2/2**
- 快速陪练出题：约 **50s → 16–23s**（并行单题请求 + 快模型）
- 计划 3 方案生成：实测约 **15.8s**（并行快模型，失败自动兜底）
- 浏览器验收：目标/计划/两轮协商/快速陪练/深度考点/目标切换/待机主动提醒/连续语音 VAD（合成音频）均通过

> 性能数字为特定本机与模型配置下的测量结果，不代表跨环境 SLO。

---

## 项目结构

```text
.
├── client/                 # React 19 + Vite + Three.js/VRM 前端
│   └── src/
│       ├── agent/          # 对话侧栏、模式、计划、待机主动性
│       ├── avatar/         # VRM 数字人、TTS 队列、VAD 连续语音
│       └── library/        # /library 材料管理页
├── server/                 # Fastify BFF + SQLite + Agent runtime
│   ├── agent.mjs           # runTurn：路由、状态机、工具编排、TurnPlan
│   ├── quiz.mjs            # 深度/快速出题、校验、评分
│   ├── plan.mjs            # 目标计划方案、协商、计划替换
│   ├── kb/                 # 入库、切块、embedding、混合检索、rerank
│   ├── harness/            # 有界工具循环、Workcard、预算/trace
│   └── providers/          # MiMo / DeepSeek / Ollama / ASR
├── docs/                   # 设计、评审、交接、测试与发布文档
│   ├── design/             # 设计契约与架构说明
│   ├── review/             # 工程评审与验收记录
│   ├── handoff/            # 会话交接记录
│   ├── DEMO.md             # 演示视频/截图脚本
│   └── PORTFOLIO.md        # 简历与面试讲述要点
├── scripts/                # smoke / eval / calibration 脚本
├── openspec/               # OpenSpec 变更提案与设计
├── ARCHITECTURE.md
├── LICENSE
└── .github/workflows/ci.yml
```

---

## 设计取舍

- **程序主导，模型受控**：单元流程、题数、评分、进度、计划变更由程序状态机拥有；模型只在当前步骤的工单边界内做局部决策
- **独立评分**：出题用 MiMo，评分强制使用 DeepSeek（不同模型族），评分失败不回退到出题模型
- **材料诚实**：材料内有引用、材料外明确标注通用知识或严格模式；不伪造来源
- **窗口快照隔离**：全局主目标可归档，每个对话窗口冻结目标快照；旧窗口不被新目标污染
- **结构化输出可验证**：JSON schema + 规则校验 + 修复重试 + 确定性兜底
- **本地优先**：BFF 只绑定 `127.0.0.1`，所有 provider Key 在服务端；默认不联网抓取
- **可回归**：每个核心链路有单元/集成测试和独立验证脚本

---

## 已知限制与后续路线

当前版本仍有明确边界，详见 [`ARCHITECTURE.md` 的当前实现边界](ARCHITECTURE.md#10-当前实现边界如实记录) 与 [`docs/README.md`](docs/README.md)：

- **连续语音 v1**：浏览器本地能量 VAD + 现有 HTTP ASR；暂不做 AEC 与语音 barge-in，保留按住说话兜底。旧设计文档中的 WebSocket 连续会话方案未在此版本实现
- **待机主动性**：已完成 MVP（sleepy + 计划/调整/薄弱点一次提醒）；尚无复杂内态（energy/mood/curiosity/relationship）
- **学习数据**：`concept-map.yaml`、`node_state`、`mastery_events`、`review_events` 尚未接入；今日学习分钟/掌握度/复习调度未做
- **联网搜索**：延期（ADR-0001），需先开通 MiMo Web Search 插件并做不可信网页输入隔离
- **运行体检/成本**：暂无成本账本、延迟/错误看板与运行体检页
- **UI 自动化**：后端 58 项测试 + 人工浏览器验收；尚未加入前端 E2E 自动化
- **多用户/部署**：当前为本地单用户；无登录、鉴权、多租户与远程部署
- **演示资产**：截图/录屏脚本见 [`docs/DEMO.md`](docs/DEMO.md)；录制文件放到 `docs/assets/`（未提交个人材料）

---

## 文档

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — 分层架构、数据流、表结构、关键设计决策
- [`docs/EVALUATION.md`](docs/EVALUATION.md) — 测试、RAG 探针、出题/评分验收与延迟优化记录
- [`docs/PERSONA.md`](docs/PERSONA.md) — 爱丽丝人设、语气、儿童/情绪陪伴安全边界
- [`docs/PORTFOLIO.md`](docs/PORTFOLIO.md) — 简历项目描述、教育/科研/治愈方向叙事与面试要点
- [`docs/DEMO.md`](docs/DEMO.md) — 60–90 秒演示脚本与录屏清单
- [`docs/README.md`](docs/README.md) — 设计/评审/交接文档索引
- [`openspec/`](openspec/) — 功能变更提案与规格

## License

代码采用 [MIT License](LICENSE)。`public/assets/avatar.vrm` 等演示资产仅用于本项目展示，使用时请遵守其来源许可。
