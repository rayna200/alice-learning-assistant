# 文档索引

这个文件夹只回答一个问题：**现在该看哪一份，哪份已经作废。**

## 一句话规则

只有 **`design/current-v3.md`（语音/学习 UI 合同）** 和 **`design/agent-runtime-spec-v1.md`（当前 Agent runtime 实现）** 是实现依据。`design/agent-infrastructure-v1.md` 是目标架构 DRAFT，不是已实现契约。`design/grounded-quiz-v1.md`、`knowledge-ingestion-v3.md`、`knowledge-retrieval-v3.md` 是已实现部分的说明；RAG v3 已于 2026-12-10 合并，合并记录见 `handoff/2026-12-10-rag-v3-merge-result.md`。

## 文件夹

```
docs/
├── README.md                         ← 你在这里
├── design/
│   ├── current-v3.md                 ← 当前设计（实现契约，v3）
│   ├── agent-runtime-spec-v1.md      ← 当前 Agent runtime 实现规范
│   ├── agent-harness-v1.md           ← 有界工具循环 harness（已确认）
│   ├── agent-harness-v1-tool-inventory.md ← A 前置：动作→工具清单（已确认）
│   ├── agent-harness-v1-tool-specs.md ← C：10 个工具规格书（已确认）
│   ├── grounded-quiz-v1.md           ← 真实知识库 + 5 题出题/评分（已实现）
│   ├── knowledge-base-v1.md          ← RAG v1 知识库设计（历史）
│   ├── knowledge-ingestion-v3.md     ← RAG v3 入库/父子索引/版本/软删除
│   ├── knowledge-retrieval-v3.md     ← RAG v3 检索/RRF/rerank/coverage/引用
│   ├── knowledge-ingestion-v1.md     ← RAG v1 入库（历史）
│   ├── knowledge-retrieval-v1.md     ← RAG v1 检索（历史）
│   ├── agent-infrastructure-v1.md    ← 目标 Agent 架构 DRAFT
│   ├── current-v2.6.md               ← 上一版（SUPERSEDED，仅追溯）
│   └── archive/
│       └── v1-superseded.md          ← 旧设计（已作废，别照着写）
├── review/
│   ├── 2026-12-10-grounded-quiz-acceptance.md ← 真实 KB/出题/评分验收（Qwen3.8-max）
│   ├── 2026-12-08-v3-eng-review.md            ← v3 工程评审（gstack 框架 + 硬件基线）
│   ├── 2026-12-05-eng-review-v2.5.md          ← 工程评审
│   ├── 2026-12-05-independent-checklist-v2.md ← 独立复审核对清单
│   └── 2026-12-05-adversarial-review.md       ← 对抗评审记录（早期设计）
├── test/
│   └── test-plan-v2.6.md             ← 测试计划（v3 的输入层增量见 OpenSpec change）
├── adr/
│   └── 0001-defer-external-supplement.md ← 外部补充链路延期记录
└── handoff/
    ├── 2026-12-11-harness-v1-implementation.md ← harness v1 实现/验证/边界
    ├── 2026-12-10-rag-v3-merge-result.md  ← RAG v3 合并结果/验证/回滚
    ├── 2026-12-10-rag-v3-merge-handoff.md ← 合并前交接（历史）
    ├── 2026-12-10-rag-v3-archive.md       ← RAG v3 归档
    └── 2026-12-09-knowledge-base-handoff.md  ← 旧知识库交接（历史）
```

概念地图在项目根目录：`../concept-map.yaml`。
输入层变更的规划工件在 `../openspec/changes/add-continuous-voice-input/`。
知识库检索变更的规划工件在 `../openspec/changes/add-knowledge-retrieval/`。

## 每份文件是什么

| 文件 | 是什么 | 版本 / 状态 |
|---|---|---|
| `design/current-v3.md` | 当前设计文档，写代码前看这份 | **v3，LOCKED — IMPLEMENTATION CONTRACT** |
| `design/agent-runtime-spec-v1.md` | 当前 Agent runtime 的真实实现：回合、模式、工具、存储、API、已知缺口 | **CURRENT — Implemented** |
| `design/agent-harness-v1.md` | 有界工具循环运行时：程序流程、Workcard、工具分工、预算/失败、断点恢复、黑盒验收 | **APPROVED — 2026-12-11；实现前按三步落地** |
| `design/agent-harness-v1-tool-inventory.md` | A 前置：从学习单元动作收敛出的 10 个工具清单、与现有工具比对、不做/选做 | **APPROVED — A 产出（2026-12-11）** |
| `design/agent-harness-v1-tool-specs.md` | C：10 个工具的四问 + 分组/次数/结果分离；grill 结论 | **APPROVED — 2026-12-11** |
| `design/grounded-quiz-v1.md` | 真实知识库检索、5 题出题、DeepSeek 评分、验收规则 | **CURRENT — Implemented; PASSED** |
| `design/knowledge-ingestion-v3.md` | RAG v3 入库：L0-L5、父子索引、artifacts、版本、软删除/重入库 | **CURRENT — Implemented** |
| `design/knowledge-retrieval-v3.md` | RAG v3 检索：dense+FTS+RRF、rerank、coverage、引用、校准 | **CURRENT — Implemented** |
| `design/knowledge-ingestion-v1.md` / `knowledge-retrieval-v1.md` / `knowledge-base-v1.md` | RAG v1 设计与实现记录 | 历史；v3 取代 |
| `design/agent-infrastructure-v1.md` | 目标 Agent 架构 DRAFT：四层存储、目标工具循环、语音层预留 | DRAFT |
| `design/current-v2.6.md` | 上一版设计，仅用于追溯 | v2.6，SUPERSEDED |
| `design/archive/v1-superseded.md` | 旧设计，只用于追溯 | v1，SUPERSEDED |
| `review/2026-12-10-grounded-quiz-acceptance.md` | 真实 KB/5 题/DeepSeek 评分验收：Qwen3.8-max 裁判通过 | PASSED — 残余 2 条边界抽检 |
| `review/2026-12-08-v3-eng-review.md` | v3 工程评审：Scope/架构/质量/测试/性能 + 本机硬件基线 | READY WITH PREREQUISITES |
| `review/2026-12-05-eng-review-v2.5.md` | 工程评审：架构、接口、数据、测试、性能 | READY；针对 v2.5/v2.6 |
| `review/2026-12-05-independent-checklist-v2.md` | 独立复审核对清单：C1-C2 / H1-H16 / M1-M5 / L1-L3 | 已全部 resolved |
| `review/2026-12-05-adversarial-review.md` | 早期设计的对抗评审：修了什么、没修什么 | 历史记录 |
| `test/test-plan-v2.6.md` | 测试计划：输入 → 预期 → 断言，含 fixtures | v2.6；PTT 专属用例在 v3 中退役 |
| `handoff/2026-12-11-harness-v1-implementation.md` | harness v1 实现：Workcard、工具 registry、bounded loop、验证、边界 | 2026-12-11 |
| `handoff/2026-12-10-rag-v3-merge-result.md` | RAG v3 合并结果：统一 DB、代码整合、修正、验证、限制、回滚 | 2026-12-10 |
| `handoff/2026-12-10-rag-v3-merge-handoff.md` | 合并前交接：源状态、数据归属、步骤 | 历史（已完成） |
| `handoff/2026-12-09-knowledge-base-handoff.md` | 旧知识库交接：上传入口、未完成解析/检索 | 历史（被 RAG v3 取代） |
| `adr/0001-defer-external-supplement.md` | 外部补充（联网）延期决策；当前只做材料优先 | Accepted (deferred) |
| `../openspec/changes/add-continuous-voice-input/` | v3 输入层变更的 proposal / spec / design / tasks | 规划完成，待 apply |
| `../openspec/changes/add-knowledge-retrieval/` | RAG v3 检索变更的 proposal / design / spec / tasks | 已实现并合并 |
| `../openspec/changes/add-knowledge-base-pipeline/` | 真实 KB/出题/评分变更 spec | 已实现并合并 |
| `../concept-map.yaml` | 10 节点概念地图，你直接改 | v1 草稿，可编辑 |

## 建议阅读顺序

1. `handoff/2026-12-10-rag-v3-merge-result.md` — 先看合并后代码/数据/验证状态。
2. `design/agent-harness-v1.md` — 下一步 harness 方案（DRAFT，待评审）。
3. `design/current-v3.md` — 先看 §0 Lock record、§2 系统不变量、§4 在线链路、§7 状态机、§14 验收标准。
3. `design/agent-runtime-spec-v1.md` — 当前 Agent runtime 实际怎么跑、哪些是 mock/未实现。
4. `design/grounded-quiz-v1.md` — 真实题/评分链路和验收口径。
5. `design/knowledge-ingestion-v3.md` / `knowledge-retrieval-v3.md` — RAG v3 入库与检索细节。
6. `design/agent-infrastructure-v1.md` — 目标 Agent 架构；和 runtime spec 对照看差距。
7. `review/2026-12-10-grounded-quiz-acceptance.md` — 出题/评分验收结果。
8. `review/2026-12-08-v3-eng-review.md` — 想知道为什么这样定、本机能不能跑、还差哪些前置时看。
9. `test/test-plan-v2.6.md` — 看学习闭环、检索、评分、安全怎么验收；PTT 专属 A1/A2/A6/A13/A14/A16 在 v3 退役。
10. `review/2026-12-05-eng-review-v2.5.md` / `design/current-v2.6.md` / `design/archive/v1-superseded.md` — 只在追溯旧决策时看。

## 当前交互（v3）

- 角色名：爱丽丝（Alice）。
- 点击一次「开始对话」进入连续会话；麦克风保持采集。
- VAD 自动切分语音段；600ms 静音 + 轻量语义延长判停；讲完一段自动进入下一轮。
- 最长单段 60 秒；少于 300ms 算误触；不做语音打断、不做 AEC。
- TTS 播放期间半双工门控，播完自动恢复聆听。
- 再次点击结束会话；静音 3-5 分钟自动结束。
- 文本模式作为麦克风/ASR 不可用时的兜底。

## 以后怎么更新

1. 改设计：新建 OpenSpec change 或 `design/` 下的新 addendum，不要直接改 `current-v3.md`。
2. 评审通过后：把旧 `current-*.md` 标为 SUPERSEDED，新版本成为实现依据。
3. 评审记录放 `review/`，测试计划放 `test/`，文件名带日期和版本。
