# ADR-0001: 延期外部补充链路（Web 搜索）

- Status: Accepted (deferred)
- Date: 2026-12-10
- Owners: 产品 / Agent runtime
- Related: `docs/design/grounded-quiz-v1.md`, `docs/design/current-v3.md` §12, `openspec/changes/add-knowledge-base-pipeline/`

## Context

当前阶段要先把爱丽丝的“查资料”接到用户上传的个人知识库，并把出题/评分做实。材料优先是产品主线；外部联网会引入来源可信度、时效、抓取安全、prompt injection、rate limit 和评测成本，当前不做。

现有代码里 `server/tools.mjs` 的 `searchWeb` 仍返回 `server/fixtures.mjs` 的假结果；`runTurn` 在材料无命中时会调用它。这会违反“材料优先、无外部补充”的当前规则。

## Decision

1. 本阶段**不实现**外部补充链路：不联网、不抓网页、不调用真实搜索 provider。
2. `search_web` 在运行时**禁用**；不得用 fixtures 冒充联网结果，也不得静默回退。
3. 材料无覆盖时，agent 明确说“材料里没讲”，并给出下一步建议（换问题/换材料/复习当前节点）。
4. 只有在用户明确要求“用通用知识/联网”时，未来版本才可以走外部补充；届时必须单独实现并标注来源，不得混入材料引用。
5. 记录为后续工作，不在本阶段实现。

## Consequences

- 短期内回答覆盖率受上传材料限制；这是有意取舍。
- 需要在前端/文案上让“材料里没讲”是可理解的状态，而不是错误。
- 现有 `search_web` fixture 兜底必须在 KB 实现时移除；测试要断言“无材料 → 无 web 调用/无 web 引用”。

## Future implementation requirements

后续补外部补充链路时，至少需要：

- provider 选择与配置（API key、超时、rate limit、成本）；
- 来源 tier（official/docs/blog/unknown）、URL、抓取时间、引用；
- 抓取内容视为不可信输入：sanitize、prompt injection 防护、长度/域名限制；
- 用户显式触发与“材料 vs 联网”标签；
- 评测（覆盖、引用正确、幻觉、延迟/成本）；
- 与知识库引用分离，禁止把网页内容写成材料 citation。

## Alternatives considered

- **现在就接 web 搜索**：覆盖更高，但引入安全/评测/成本复杂度，且会稀释“材料优先”的产品定位；拒绝。
- **保留 fixture 假联网**：实现最简单，但会误导用户、无法验收；拒绝。
