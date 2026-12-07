# 文档索引

这个文件夹只回答一个问题：**现在该看哪一份，哪份已经作废。**

## 一句话规则

只有 **`design/current-v2.6.md`** 是实现依据。其他都是评审、测试或历史。

## 文件夹

```
docs/
├── README.md                         ← 你在这里
├── design/
│   ├── current-v2.6.md               ← 当前设计（实现契约）
│   └── archive/
│       └── v1-superseded.md          ← 旧设计（已作废，别照着写）
├── review/
│   ├── 2026-12-05-eng-review-v2.5.md          ← 工程评审
│   ├── 2026-12-05-independent-checklist-v2.md ← 独立复审核对清单
│   └── 2026-12-05-adversarial-review.md       ← 对抗评审记录（早期设计）
└── test/
    └── test-plan-v2.6.md             ← 测试计划
```

概念地图在项目根目录：`../concept-map.yaml`。

## 每份文件是什么

| 文件 | 是什么 | 版本 / 状态 |
|---|---|---|
| `design/current-v2.6.md` | 当前设计文档，写代码前看这份 | **v2.6，APPROVED — FROZEN** |
| `design/archive/v1-superseded.md` | 旧设计，只用于追溯 | v1，SUPERSEDED |
| `review/2026-12-05-eng-review-v2.5.md` | 工程评审：架构、接口、数据、测试、性能 | READY；v2.5 独立验证，v2.6 点击说话已备注 |
| `review/2026-12-05-independent-checklist-v2.md` | 独立复审核对清单：C1-C2 / H1-H16 / M1-M5 / L1-L3 | 已全部 resolved |
| `review/2026-12-05-adversarial-review.md` | 早期设计的对抗评审：修了什么、没修什么 | 历史记录 |
| `test/test-plan-v2.6.md` | 测试计划：输入 → 预期 → 断言，含 fixtures | v2.6 |
| `../concept-map.yaml` | 10 节点概念地图，你直接改 | v1 草稿，可编辑 |

## 建议阅读顺序

1. `design/current-v2.6.md` — 先看「Problem Statement」「What Makes This Cool」「Constraints」「Premises」，再看 §2-§10 的工程契约。
2. `test/test-plan-v2.6.md` — 看每个交互怎么验收。
3. `review/2026-12-05-eng-review-v2.5.md` — 想知道「为什么这么定」时看。
4. `design/archive/v1-superseded.md` — 只在追溯旧决策时看，不要照它写。

## 当前交互（v2.6）

- 角色名：爱丽丝（Alice）。
- 点击麦克风开始录音，再点一次结束并发送。
- 最长 60 秒自动结束；少于 300ms 算误触；`Esc` 取消。
- 她说话时点击麦克风 = 打断。
- Space 在输入框里只打空格，不再需要按住说话。

## 以后怎么更新

1. 改设计：新建 `design/v2.7.md`，不要直接改 `current-v2.6.md`。
2. 评审通过后：把 `current-v2.6.md` 移到 `design/archive/`，把新版本改名为 `design/current-v2.7.md`。
3. 评审记录放 `review/`，测试计划放 `test/`，文件名带日期和版本。
