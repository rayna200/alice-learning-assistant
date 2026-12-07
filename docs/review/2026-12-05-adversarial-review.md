# 对抗评审记录 — 二次元陪伴型数字人 v1

日期：2026-12-05
评审对象：`docs/design/archive/v1-superseded.md`（冻结版；`~/.gstack/projects/footballagent/hp-unknown-design-20261202-214425.md` 为评审源）
评审方式：独立 subagent 冷读，3 轮，事实 / 假设分栏（文档内 `Facts vs Assumptions`）

## 结论

- 文档已冻结：`Status: APPROVED — FROZEN (2026-12-05)`。
- 质量分：7/10。
- 评审共报告 58 条（跨轮重复计数），确认解决 20 条。
- 最后一轮剩 3 条 blocking + 19 条 minor。
- 评审后修掉 3 条 blocking（确定性验证 3/3）和 2 条产物 minor（R3-20、R3-21）。
- 未修 17 条 minor，记录在文档的 `## Reviewer Concerns` 段；它们不改变冻结设计的行为。

## 轮次

| 轮次 | 新增 blocking | 新增 minor | 确认解决（含 prior） | 质量分 |
|---|---:|---:|---:|---:|
| 1 | 9 | 8 | 0 | 5/10 |
| 2 | 4 | 15 | 13 | 7/10 |
| 3 | 3 | 19 | 20 | 7/10 |

## 修掉的 blocking（16 条）

| ID | 问题 | 修法 |
|---|---|---|
| R1-1 | 「按住说话」和「VAD 常听/语音打断」矛盾 | 统一为 push-to-talk + 按键打断；v1 不做常听 |
| R1-2 | 外放时自己的 TTS 触发 VAD，自打断 | v1 半双工，不做语音打断；AEC 放 M2 |
| R1-3 | 节点 → chunk 映射没有流程 | BFF 给候选 chunk，你确认后写回 YAML；未映射走全局检索 |
| R1-4 | 检索门控和「没讲」判定没定义 | top-k=6、阈值 0.35、全材料回退、引用格式、部分覆盖规则 |
| R1-5 | mastery 0-5 与「已学/未学」并存，推荐规则缺失 | mastery 0-5 手动；前置软约束；推荐规则；quiz 分不自动改 mastery |
| R1-6 | chunk id 是位置 id，重摄入会错位 | 内容哈希 id；重摄入标 stale，不静默改指向 |
| R1-7 | persona 和教学行为没写 | 新增 `Persona & Teaching Rules`：语气、产品视角、12 岁表弟规则、追问 |
| R1-8 | 评分没有 answer key 和锚点 | 生成器产出隐藏 `answer_key` + 0-5 锚点；DeepSeek Flash 按锚点评分 |
| R1-9 | 延迟指标与仪表盘对不上 | 定义 `ptt_press` / `reaction_start` / `ptt_release` / `barge_in_keypress` / `audio_stopped` 与三个公式 |
| R2-1 | Space 在输入框里会触发录音 | 焦点在 input/textarea/contenteditable 时 Space 只打空格；用 Ctrl+Space 或麦克风按钮 |
| R2-2 | 音频 filler 被开着的麦克风收进去 | 首反应改为纯视觉，v1 不播音频 filler |
| R2-3 | 节点 chunk 没命中就直接说「没讲」，漏掉同材料其他节点 | 先回退到全材料检索；命中则标注「不在当前节点」 |
| R2-4 | 未映射节点的讲解/出题行为没定义 | 未映射节点用会话材料全局检索；无材料不能进入学习会话 |
| R3-1 | Stage 1 仍写「缓存 filler」，与纯视觉首反应矛盾 | Stage 1 改为纯视觉；验收按住麦克风时无音频 filler |
| R3-2 | 部分覆盖没对未覆盖部分走全材料回退 | 未覆盖部分先全材料检索；全材料也没命中才列缺口 |
| R3-3 | 「为什么？」这类追问没有检索 query，容易误判「没讲」 | 追问 query = 上一轮问题 + 回答 + 当前追问；继承上一轮 chunk |

## 评审后手动修的产物问题（2 条）

| ID | 问题 | 处理 |
|---|---|---|
| R3-20 | `concept-map.yaml` 的 chunk id 示例和设计公式不一致 | 改成 `m-<material_id>-<8hex>` 形状（如 `m-3f2a-9c21b4d7`） |
| R3-21 | `docs/design/archive/v1-superseded.md` 是旧版，和冻结设计冲突 | 冻结时用最终版覆盖 |

## 未修的 minor（17 条）

这些不改变冻结设计的行为；实现时按右列处理，或在下一版再改。

| ID | 问题 | 处理 |
|---|---|---|
| R3-4 | 追问节奏（讲解/测验/闲聊）没有按轮次类型定义 | 实现时：讲解后追问；测验反馈后不追问；闲聊按 persona 追问 |
| R3-5 | stale chunk 是否参与检索没写 | 实现时 stale 一律排除；只剩 stale 视为未映射 |
| R3-6 | 每题锚点 vs 统一锚点 | v1 用统一 0-5 锚点；生成器只出 answer_key + 来源 chunk |
| R3-7 | 没有候选节点时的行为没写 | 实现时提示「没有符合条件的下一个节点，你来选」 |
| R3-8 | PTT 空按 / 空 ASR 没定义 | 实现时丢弃空输入，回 idle，不调 LLM |
| R3-9 | Assignment 没带 answer_key/锚点 | Assignment 定位为 smoke test；正式评分 prompt 在 Stage 2 校准 |
| R3-10 | 0.35 阈值未校准 | Stage 2 用 5/5/5 测试集校准，记录相似度分布；换 embedding 重校准 |
| R3-11 | 关键词过滤的 tokenizer / 同义词问题 | v1 只做降噪；阈值命中优先；无实词跳过 |
| R3-12 | M1/M2/M3 边界没定义 | Stage 3 就是 M2；冻结文档已写「桌宠 M2」 |
| R3-13 | YAML 重载 / 解析错误没定义 | 实现时 per-request read；解析失败保留上一版有效 map 并报错 |
| R3-14 | 各服务重试策略没定义 | 实现时每个服务重试 1 次 + 退避；用户可见错误文案 |
| R3-15 | 「语料」推断过度 | 保留为观察；下一版可改成假设或补证据 |
| R3-16 | 未映射会话的 query / top-k / quiz 范围没写 | 实现时 query = 节点 title + summary，top-k=6；补未映射测试 |
| R3-17 | 回退标注文案不一致 | 统一用「不在当前节点，但在你给的材料里」 |
| R3-18 | Ctrl+Space 与中文输入法可能冲突 | 以麦克风按钮为可靠路径；PTT 键可配置 |
| R3-19 | 通用知识接受路径未测 | Stage 2 测试集加一条：接受通用知识 → 标注「通用知识（非材料）」 |
| R3-22 | 普通聊天模式没定义 | 普通聊天 = Stage 1 无材料模式；回答标注「通用知识（非材料）」 |

## 产物

- 冻结设计：`docs/design/archive/v1-superseded.md`
- 评审源：`~/.gstack/projects/footballagent/hp-unknown-design-20261202-214425.md`
- 轮次 JSON：`~/.gstack/projects/footballagent/hp-unknown-design-20261202-214425.md.review.t1nwUh/round-1.json`、`round-2.json`、`round-3.json`
- 概念地图：`concept-map.yaml`
