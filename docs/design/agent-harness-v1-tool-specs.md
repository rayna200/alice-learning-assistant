# Agent Harness v1 — 工具规格书（C）

Date: 2026-12-11  
Status: **APPROVED — C 工具规格书（2026-12-11 grill 全按推荐确认）**  
输入：`agent-harness-v1-tool-inventory.md`（A，已确认）+ `agent-harness-v1.md`（B，已确认）。  
本文只写每个工具的 4 个问题与 3 条规矩；工具 schema、具体 API、超时实现在 B/后续实现中落地。

## 0.0 Grill 确认记录（2026-12-11）

| 问题 | 结论 |
|---|---|
| Q1 预算口径 | 3 次只算模型可见检索工具；程序绑定工具按流程事件计数，不占 agent 3 次 |
| Q2 检索范围 | scope 由程序固定；agent 只改 query/top_k；read_section 只读本回合 search hit 的 section，≤2 次 |
| Q3 测验可见性 | generate/score/record/advance 对 agent 完全不可见；程序组装用户内容 |
| Q4 失败/重复 | 评分失败不自动重试、不写 attempt；同答案幂等、不同答案 409；跳过不评分 |
| Q5 计划变更 | 只新增/修改未来项；不删除、不改已完成、不绕过确认；每 unit 最多 1 条 pending |
| Q6 记忆/计划 | remember 只写 summary+weak_points；get_plan 只 today/week；都由程序注入 Workcard |
| Q7 引用归属 | agent 只给 used_chunk_ids；quote/citation 由程序从 chunk 重建；禁止复述 chunk id/quote/JSON |

## 0. 读法

每个工具固定回答 4 个问题：

1. **什么时候该用？**
2. **用这个工具能得到什么？**
3. **用完之后下一步是什么？**
4. **这个工具不能被拿来做什么？（穷举）**

然后附 3 条规矩：

- **分组**：归哪个领域、和同领域工具什么关系。
- **次数**：一回合/一次流程事件最多调用几次；v1 给宽松上限，后续按评测收紧。
- **结果分离**：哪些结果回到 agent 组织语言；哪些是操作指令，直接交给前后端执行；agent 禁止绕过或复述什么。

## 0.1 全局边界

- **模型可见工具只有 2 个**：`search_materials`、`read_section`。
- **程序绑定工具 8 个**：`generate_quiz`、`score_quiz_answer`、`record_quiz_attempt`、`advance_question`、`recall_memory`、`remember`、`get_plan`、`propose_plan_change`。它们不出现在模型 tool list 里。
- **v1 预算**：每个 agent 回合最多 3 次工具调用、3 轮模型；search 8s、read 3s、回合 25s。per-tool 次数是上限，不是目标。
- **不做**：联网/抓网页、代码执行、模型选测验/评分/进度、模型写记忆/计划、面试真实评分。
- **结果分离总则**：
  - 只有 `search_materials` / `read_section` 的紧凑结果回到 agent，用于判断和措辞。
  - 其余工具结果是**操作指令**：写 DB、推进流程、渲染 UI；agent 不执行、不改写、不复述。
  - 引用、分数、题目内部字段、工具 JSON、chunk id、answer_key/rubric 不得由 agent 原样复述；引用由程序从 chunk 重建，UI 展示。
  - agent 只能用自己的话总结用户可见内容；不得读工具 JSON、不得读内部字段。

## 0.2 工具关系

```
search_materials → read_section（片段不够时）

generate_quiz → [题目下发] → score_quiz_answer → record_quiz_attempt → advance_question
                                                        ↘ remember（低分/卡点）
                                                        ↘ propose_plan_change（低分/计划请求）

recall_memory / get_plan → 程序注入 Workcard → agent 组织语言
```

- 检索：search 先，read 后；read 不独立于 search。
- 考评：generate 创建；score 打分但不落库；record 落不可变 attempt；advance 推进/完成。
- 进度：record → advance；跳过 = record(skipped) + advance。
- 记忆：recall 读、remember 写；都不是模型工具。
- 计划：get_plan 读、propose 只写 pending；确认/拒绝是用户/API。

---

## 1. `search_materials` — 查材料

**1. 什么时候该用？**  
教学/检查回合需要材料依据时；用户问概念、区别、流程、业务应用、材料里的做法时；partial/zero 后需要换说法或缩小范围时；追问需要上一轮材料上下文时。  
不用于：闲聊、计划、测验评分、记忆查询、管理面操作。

**2. 用这个工具能得到什么？**  
`{coverage, hits, sections, warnings, meta}`：coverage 为 full/partial/zero；hits 是紧凑片段（chunk_id、material、chapter、section、heading、text、score）；sections 是命中节的上下文；citations 是程序可重建的引用候选。zero 时没有 hits/citations。

**3. 用完之后下一步是什么？**  
- full + ≥1 有效引用 → 停止检索，组织回答，提交 `used_chunk_ids`。  
- partial → 判断主要求是否已覆盖：覆盖则回答并声明缺口；未覆盖则换说法/缩小范围再查。  
- zero → 换一次说法；仍 zero 则明确说“材料里没讲”，不联网、不编。  
- 片段被截断/需要前后文 → `read_section`。  
- 预算/时限到 → 用已有结果收尾。

**4. 这个工具不能被拿来做什么？（穷举）**  
- 不能联网、抓网页、读任意 URL。  
- 不能读整节或指定 section（那是 `read_section`）。  
- 不能越过程序设置的 scope 去搜全库/别的材料/已删除或 artifact 材料。  
- 不能写 DB、改 role、上传/删除/恢复材料。  
- 不能出题、评分、记录 attempt、推进题目、改计划、写记忆。  
- 不能返回 answer_key、rubric、内部 prompt、原始 embedding、SQL、完整 DB 行。  
- 不能把 fixture/通用知识伪装成材料，也不能返回工具结果之外的引用。  
- 不能重复同一 query；不能超过本回合次数；不能把 raw hits 直接透传给用户。  
- 不能用于 quiz 评分/计划/命令分支；不能替代 `read_section`。

**规矩**

- **分组**：检索类；与 `read_section` 同域。search 负责“有没有/在哪”，read 负责“完整上下文”。  
- **次数**：每 agent 回合 ≤3 次（v1 宽松上限；含初始查询与换说法）；总工具调用 ≤3。相同 query 不执行，返回 `DUPLICATE_QUERY`。  
- **结果分离**：  
  - 回 agent：coverage、紧凑 hits/sections、warnings、meta；用于判断与措辞。  
  - 回程序：完整 hits、chunk ids、citations 候选；用于最终引用重建。  
  - 回前端：只显示程序重建后的最终 citations。  
  - agent 禁止：复述 chunk id、原始 quote、工具 JSON、内部 meta；禁止把 search 结果当最终引用；禁止绕过程序直接读库。

---

## 2. `read_section` — 读整节

**1. 什么时候该用？**  
已经有一次 search hit，但片段被截断、缺少前后文、或需要读完整节才能判断/回答时；一次读取只针对本次 hit 指向的 section。

**2. 用这个工具能得到什么？**  
完整 section 文本、heading_path、page、token_count、是否被截断；不产生新的 coverage，也不改变已有 citations。

**3. 用完之后下一步是什么？**  
用完整上下文组织回答或判断是否还需要一次 search；引用仍从 chunk 重建。读完后通常应停止检索并回答；预算不足则用已有内容收尾。

**4. 这个工具不能被拿来做什么？（穷举）**  
- 不能在没有 search hit 时直接读任意 section。  
- 不能读多个 section、不能按 material 扫全库、不能读 scope 外/已删除/artifact 材料。  
- 不能替代 search（不负责“有没有”）。  
- 不能联网、不能返回 answer_key/rubric/内部字段/原始 DB 行。  
- 不能写 DB、出题、评分、记录、推进、改计划、写记忆。  
- 不能把整节原文直接透传给用户；不能用它绕过引用重建。  
- 不能重复读同一 section；不能超过本回合次数。

**规矩**

- **分组**：检索类；`search_materials` 的下游工具，先 search 后 read。  
- **次数**：每 agent 回合 ≤2 次；总工具调用 ≤3。同一 section 不重复读。  
- **结果分离**：  
  - 回 agent：section 文本与 heading，用于理解/措辞。  
  - 回程序：section 元数据与 chunk 边界；用于引用重建。  
  - 回前端：不直接显示整节原文；只显示最终 citations。  
  - agent 禁止：把整节原文当回答复述、复述 chunk id/工具 JSON、绕过程序引用。

---

## 3. `generate_quiz` — 出测验

**1. 什么时候该用？**  
程序进入 `quiz_ready`、确认单元/材料范围后，调用一次生成 5 题；复习模式可复用同一工具。模型不能调用。

**2. 用这个工具能得到什么？**  
一个已校验的 quiz session：5 道题、5 种题型、public 题面/来源标签，以及服务端保存的 answer_key/rubric/source_chunk_ids。生成/校验失败则报错，不产生半成品 session。

**3. 用完之后下一步是什么？**  
程序激活第 1 题、写 `active_question_json`、把 public question 下发给 UI；模型不参与“出题后怎么问”。失败则显示明确错误，不伪造题目。

**4. 这个工具不能被拿来做什么？（穷举）**  
- 不能由模型调用、不能被模型改题数/题型/难度。  
- 不能生成不是 5 题、不是 5 种题型、没有 source_chunk_ids 的题。  
- 不能联网、不能从 fixture 出题、不能出面试题。  
- 不能把 answer_key/rubric/内部 prompt 下发给前端或 agent。  
- 不能评分、记录 attempt、推进题目、改计划、写记忆。  
- 不能为同一 unit 重复开多个 session；不能在 unit 完成后继续出题。  
- 不能绕过 validator 或把未校验 session 标成 ready。

**规矩**

- **分组**：考评类；创建阶段，位于 score/record/advance 之前。  
- **次数**：每个 unit/session ≤1 次；校验失败最多内部修复 1 次，仍失败即失败，不重开。  
- **结果分离**：  
  - 回程序：session、5 题的 internal 数据；用于后续评分。  
  - 回前端：只给 public question + source_label；不显示 quote/answer_key。  
  - 回 agent：无；agent 不参与出题/发题。  
  - agent 禁止：读取/复述 answer_key、rubric、source chunk 原文；禁止声称自己出了题。

---

## 4. `score_quiz_answer` — 评分作答

**1. 什么时候该用？**  
程序有 active question、有非空答案、且不是跳过时，调用一次独立评分；每个问题最多一次评分。

**2. 用这个工具能得到什么？**  
score（0-5）、band（full/half/off_topic）、missing_points、feedback、model/latency/usage。**不写 attempt**。评分不可用/超时返回 `SCORE_UNAVAILABLE`，不产生分数。

**3. 用完之后下一步是什么？**  
程序先 `record_quiz_attempt` 落库，再 `advance_question` 推进；低分时程序发起补讲检索、提议计划、记录记忆。评分失败则不记录、不推进，允许用户重答。

**4. 这个工具不能被拿来做什么？（穷举）**  
- 不能由模型调用、不能改分数/band、不能看 answer_key 后自己打分。  
- 不能在无 question/answer/source/answer_key/rubric 时评分。  
- 不能评 skipped（跳过由程序直接记 band=skipped）。  
- 不能评分面试、闲聊、check、任意文本。  
- 不能写 attempt、推进、改计划、写记忆。  
- 不能回退 MiMo 或与 harness 同模型评分。  
- 不能把内部评分 prompt/answer_key 返回给前端或 agent。  
- 不能同一题自动重复评分；不能覆盖已有 attempt。

**规矩**

- **分组**：考评类；generate 之后、record 之前；只打分，不落库。  
- **次数**：每个问题 ≤1 次；失败不自动重试；用户重答时再走一次。  
- **结果分离**：  
  - 回程序/前端：score/band/missing/feedback；UI 显示分数与反馈。  
  - 回 agent：无；程序组装反馈，agent 不参与评分。  
  - agent 禁止：复述 answer_key/rubric/内部 prompt；禁止声称自己评分。

---

## 5. `record_quiz_attempt` — 记录作答

**1. 什么时候该用？**  
评分成功后，或跳过时写入 band=skipped；每个问题最多一条 attempt。程序调用。

**2. 用这个工具能得到什么？**  
不可变 attempt（题目、答案、分数、band、missing、feedback、model、latency）。同一答案重复提交返回已有 attempt + `already_scored`；不同答案返回 `ALREADY_SCORED`。

**3. 用完之后下一步是什么？**  
程序调用 `advance_question`；若记录失败，不推进，稍后重试记录（评分结果已存在，不重新评分）。

**4. 这个工具不能被拿来做什么？（穷举）**  
- 不能由模型调用、不能改/删 attempt、不能覆盖旧答案。  
- 不能在无 question/answer 时记录；不能记录不同答案到已评分题。  
- 不能在评分失败时伪造 attempt；不能先记录后评分（跳过除外）。  
- 不能记录 answer_key/内部 prompt/工具 JSON。  
- 不能推进、评分、改计划、写记忆；不能跨 unit/session 记录。  
- 不能绕过 question_id 唯一约束；不能重复记录同一题。

**规矩**

- **分组**：进度类；score 之后、advance 之前；不可变记录。  
- **次数**：每个问题 ≤1 条 attempt；跳过也走一次（band=skipped）。  
- **结果分离**：  
  - 回程序：attempt id/状态；UI 显示分数/反馈。  
  - 回 agent：无；agent 不参与记录。  
  - agent 禁止：复述 attempt 原始 JSON、内部字段；禁止声称自己记录了进度。

---

## 6. `advance_question` — 推进题目

**1. 什么时候该用？**  
当前问题已有 attempt（含 skipped）后，程序调用一次，切到下一题；最后一题时完成本组。

**2. 用这个工具能得到什么？**  
下一题的 public question，或 `completed` + 本组小结；同时更新 current_index/status/active_question，最后写 unit 完成状态。

**3. 用完之后下一步是什么？**  
有下一题：程序设置 active_question、UI 显示下一题；已完成：UI 显示小结，unit completed。推进失败则保留当前题，重试幂等。

**4. 这个工具不能被拿来做什么？（穷举）**  
- 不能由模型调用、不能跳题（跳题必须先有 skipped attempt）。  
- 不能在无 attempt 时推进；不能重复推进同一题；不能改题数/题型。  
- 不能出题、评分、记录、改计划、写记忆。  
- 不能提前完成/绕过最后一题；不能推进 stale/不存在/别的 session。  
- 不能把 answer_key/内部字段下发给前端或 agent。

**规矩**

- **分组**：进度类；record 之后；完成单元并入本工具。  
- **次数**：每个问题 ≤1 次；同题重试必须幂等。  
- **结果分离**：  
  - 回程序：next/completed、状态；前端显示下一题或小结。  
  - 回 agent：无；agent 不参与推进/完成。  
  - agent 禁止：复述内部状态/answer_key；禁止声称自己推进了题目。

---

## 7. `recall_memory` — 回忆记忆

**1. 什么时候该用？**  
程序进入教学/复习/计划步骤，需要上次卡点、薄弱点或会话摘要时；每回合最多一次。模型不能调用。

**2. 用这个工具能得到什么？**  
summary、weak_points、scope（unit/conversation/profile）摘要；不返回原始记忆行。

**3. 用完之后下一步是什么？**  
程序把摘要注入 Workcard；agent 可用于个性化回答；回合结束若有新卡点，程序再调用 `remember`。

**4. 这个工具不能被拿来做什么？（穷举）**  
- 不能由模型调用、不能写/改/删记忆。  
- 不能任意搜索全库、跨 scope 扫数据、读 answer_key/评分内部字段。  
- 不能把记忆当材料引用，不能伪造“上次卡点”。  
- 不能改计划、评分、记录、推进、出题。  
- 不能返回原始 DB 行/PII；不能越过程序注入。

**规矩**

- **分组**：记忆类；读半部分，与 `remember` 成对。  
- **次数**：每 agent 回合 ≤1 次；按 scope 由程序指定。  
- **结果分离**：  
  - 回程序：summary/weak_points；注入 Workcard。  
  - 回 agent：仅摘要（用于措辞）；不回原始行。  
  - 回前端：记忆面板摘要。  
  - agent 禁止：复述原始 DB/内部字段；禁止把记忆冒充材料。

---

## 8. `remember` — 记录记忆

**1. 什么时候该用？**  
教学命中材料后、测验低分后、check 发现漏点后，由程序写入单元/会话记忆；每回合最多一次。

**2. 用这个工具能得到什么？**  
memory id、scope、summary；写入 unit + conversation 记忆；不返回原始记忆内容。

**3. 用完之后下一步是什么？**  
继续当前流程；UI 记忆面板更新；写入失败只记 warning，不阻断回合。

**4. 这个工具不能被拿来做什么？（穷举）**  
- 不能由模型调用、不能任意写长文本/PII/answer_key/原始 chunk。  
- 不能覆盖 profile 记忆、不能删除记忆、不能跨 scope 乱写。  
- 不能改计划、评分、记录 attempt、推进、出题。  
- 不能把工具日志/内部 prompt 写进记忆；不能把记忆当答案来源。

**规矩**

- **分组**：记忆类；写半部分，与 `recall_memory` 成对。  
- **次数**：每 agent 回合 ≤1 次；低分/卡点事件由程序触发。  
- **结果分离**：  
  - 回程序：memory id/状态；UI 更新摘要。  
  - 回 agent：仅 ack（可选）；不回写入内容。  
  - agent 禁止：声称自己写了记忆/复述内部字段。

---

## 9. `get_plan` — 读取计划

**1. 什么时候该用？**  
程序进入计划步骤，或 Workcard 需要计划上下文时；每回合最多一次。模型不能调用。

**2. 用这个工具能得到什么？**  
今天/本周计划项摘要（date、activity、target_minutes、status、node）；不返回原始 DB 行。

**3. 用完之后下一步是什么？**  
程序注入 Workcard 或组装计划回答；若用户要改计划，程序调用 `propose_plan_change`，不直接改。

**4. 这个工具不能被拿来做什么？（穷举）**  
- 不能由模型调用、不能写/改/删计划、不能确认/拒绝变更。  
- 不能计算 mastery、不能跨用户/跨 scope 查询。  
- 不能把计划当材料引用、不能改日程、不能改 target。  
- 不能评分、记录、推进、出题、写记忆。

**规矩**

- **分组**：计划类；读半部分，与 `propose_plan_change` 成对。  
- **次数**：每 agent 回合 ≤1 次；range 限 today/week（v1）。  
- **结果分离**：  
  - 回程序：计划项摘要；注入 Workcard/计划面板。  
  - 回 agent：仅摘要；不回原始行。  
  - 回前端：计划面板。  
  - agent 禁止：复述原始 DB、声称自己改了计划。

---

## 10. `propose_plan_change` — 提议计划变更

**1. 什么时候该用？**  
测验低分或用户明确提出计划调整时，由程序生成一条 pending 变更；每回合最多一次。

**2. 用这个工具能得到什么？**  
pending request id + change 描述（新增/修改未来计划项）；计划本身未改变；UI 显示确认卡。

**3. 用完之后下一步是什么？**  
用户在前端确认/拒绝；程序应用或忽略；agent 只能说“已提议，等你确认”，不能说“已改”。

**4. 这个工具不能被拿来做什么？（穷举）**  
- 不能由模型调用、不能直接改/删计划、不能绕过确认。  
- 不能改过去已完成项、不能一次提多个 pending、不能重复提同一变更。  
- 不能改 target/日程之外的内容；不能评分、记录、推进、出题、写记忆。  
- 不能把 pending 说成已生效；不能返回原始 DB。

**规矩**

- **分组**：计划类；写 pending 半部分，与 `get_plan` 成对。  
- **次数**：每 agent 回合 ≤1 次；每个 unit 最多 1 条 pending（v1）。  
- **结果分离**：  
  - 回程序/前端：pending request + 确认卡；计划不变。  
  - 回 agent：仅 request_id/change 摘要（用于措辞）。  
  - agent 禁止：复述原始 DB、声称已改计划、绕过确认。

---

## 11. 已确认的边界（2026-12-11）

1. 总预算：3 次模型可见工具/回合；程序绑定工具按流程事件计数，不占这 3 次。
2. `read_section`：只读本回合 search hit 指向的 section；≤2 次。
3. `search_materials` scope：程序固定；agent 只改 query/top_k。
4. program-bound 结果：对 agent 不可见；agent 只在 recall/get_plan 时拿程序注入摘要。
5. 评分失败：不自动重试、不写 attempt；用户重答才重评。
6. 跳过：record(skipped) + advance；不调用评分模型。
7. `propose_plan_change`：只新增/修改未来项；不删除、不改已完成；每 unit ≤1 pending。
8. `remember`：只写 summary/weak_points；禁止原文/answer_key/PII。
9. `get_plan`：v1 只 today/week。
10. 引用：agent 只给 used_chunk_ids；quote/citation 由程序重建；禁止复述 chunk id/quote/JSON。
11. 测验流程：agent 不参与 generate/score/record/advance。
12. 工具次数口径：3 次只指模型可见检索工具；程序绑定不占 agent 预算。
