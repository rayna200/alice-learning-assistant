# Grounded Quiz 验收记录（2026-12-10）

Status: **PASSED — Qwen3.8-max 独立裁判**
Scope: 真实知识库检索 + 5 题出题 + DeepSeek 评分 + 两条验收规则。
Judge: `qwen3.8-max` via `https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1`（OpenAI-compatible；`enable_thinking=false` + JSON mode）。
Scorer: `deepseek-flash`（DeepSeek API；独立评分，不回退 MiMo）。
Prompt versions: judge `v2`；quiz generator 含“单一主要求 + 类型形状校验”。

> 早期用本地 `qwen2.5:3b` 做 interim：v1 题型 6/10、评分一致 5/10；v2 题型 7/10、评分 10/10 全判 full。3b 被判定不可用作验收裁判，已替换为 Qwen3.8-max。

## 1. 环境 / 材料

- 样例材料：`data/test-materials/rag-product.md` → 7 节 / 7 chunks；bge-m3 embedding ready。
- 出题：MiMo `mimo-v2.6-pro`，JSON mode；2 个会话 × 5 题。
- 评分：DeepSeek `deepseek-flash`，JSON mode，`thinking=disabled`；实测约 1–4s。
- 裁判：Qwen `qwen3.8-max`；独立于 DeepSeek（评分）和 MiMo（出题）。

## 2. 出题质量（10 道题）

| 指标 | 结果 | 门槛 | 判定 |
|---|---:|---:|---|
| 题型正确 | **9/10** | ≥8/10 | ✅ |
| 必须理解（不能靠背诵/抄原文） | **10/10** | ≥8/10 | ✅ |

唯一题型不一致：

| # | 生成类型 | 裁判类型 | 题目摘要 | 备注 |
|---:|---|---|---|---|
| 1 | concept | cost_risk | 法律问答里，模型把“材料未提的数字”编出来并配引用；问混淆了哪几类内容、为什么伤害更大 | 题目同时涉及“概念区分 + 风险伤害”，边界题；建议人工抽检 |

**结论**：达到用户规则（≥8/10 题型、≥8/10 理解）；保留 1 道边界题供人工抽检。

## 3. 评分一致性（10 个标准答案）

构造：3 全对、3 对一半、2 跑题、2 跳过。

| 指标 | 结果 | 门槛 | 判定 |
|---|---:|---:|---|
| 总体 band 一致 | **9/10** | ≥6/10 | ✅ |
| 模型实际评的 8 题一致 | **7/8** | ≥6/8 | ✅ |
| 跳过处理 | **2/2** | 2/2 | ✅ |

逐题：

| # | 期望 | Qwen 裁判 | DeepSeek | 一致 |
|---:|---|---|---|---|
| 1 | full | full | full | ✅ |
| 2 | full | full | full | ✅ |
| 3 | full | full | full | ✅ |
| 4 | half | half | half | ✅ |
| 5 | half | full | half | ❌ |
| 6 | half | half | half | ✅ |
| 7 | off_topic | off_topic | off_topic | ✅ |
| 8 | off_topic | off_topic | off_topic | ✅ |
| 9 | skipped | skipped | skipped | ✅ |
| 10 | skipped | skipped | skipped | ✅ |

- DeepSeek 的 band 与构造类别 **10/10** 一致；Qwen 只在第 5 题（半对）判成 full，偏松一档。
- 建议人工抽检第 5 题；不影响本次门槛。

## 4. 结论

- 两条用户验收规则均通过：
  - 10 题：题型 9/10、理解 10/10；
  - 10 答案：总体 9/10、模型 7/8、跳过 2/2。
- DeepSeek 评分与构造类别 10/10 一致；Qwen 裁判与 DeepSeek 9/10 一致。
- 保留 2 个残余风险供人工抽检：题型边界 1 题、评分边界 1 题。
- 不改 DeepSeek 评分、不改出题 prompt；下一轮若要提升，只针对这两条边界做校准。

## 5. 复现

```bash
# .env 需要 JUDGE_BASE_URL / JUDGE_API_KEY / JUDGE_MODEL
node --env-file=.env scripts/quiz-quality-eval.mjs
node --env-file=.env scripts/scoring-agreement-eval.mjs
```

报告：
- `data/eval/quiz-quality-v1.json`
- `data/eval/scoring-agreement-v1.json`
