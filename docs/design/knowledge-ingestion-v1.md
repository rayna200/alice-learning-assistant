# 知识摄入设计 v1（Knowledge Ingestion v1）

Date: 2026-12-09
Status: **DRAFT — for review**（未锁定；评审通过后再进入 LOCKED）
Scope: **内容 → 可检索知识单元**的全过程：基础学习材料、实时知识热点、外部信息、解析、结构、切块、embedding、入库、版本与生命周期。
Not in scope: 检索排序、覆盖率判定、引用选择、回答生成（见 `knowledge-retrieval-v1.md`）；业务代码/API 实现。
Related: `docs/design/current-v3.md`（LOCKED）、`docs/design/agent-infrastructure-v1.md`（DRAFT）、`docs/handoff/2026-12-09-knowledge-base-handoff.md`。

> 一句话：把「用户上传的教材」和「外部实时热点」都变成同一种**可检索、可引用、可追溯**的知识单元；先把内容怎么进来、怎么切、怎么存说清楚，再进入工程实现。
> 存储设计：§8.6-§8.11 给出评审用 SQLite schema、父子索引落表方式与存取规则；最终迁移脚本在实现阶段锁定。

## 0. 先看这页

### 0.0 实现状态（2026-12-10，v1.1）

| 能力 | 状态 |
|---|---|
| **章 = collection，可含多个 document** | **已实现**：一个文件夹 = 一章；章下多 md/html/pptx |
| md / html / txt / pptx 上传 → L0-L5 → bge-m3 → ready | **已实现**（md/html/txt/pptx parser） |
| md 结构/切块/span/chunk ID | 已实现 |
| 真实 BGE-M3（Ollama 0.40.21） | 已实现；1024d，短 query p50 87ms |
| PDF 解析入库 | 未接；上传会接收，状态 pending |
| 热点采集/外部信息 | 未接；表结构预留 |
| 检索（`search_materials`） | 已实现：SQLite + dense/FTS/RRF + section 展开 + coverage + citations；真实 5/5/5 校准待做 |

> **v1.1 结构升级**：`collections` 表作为“章”，`materials.collection_id` 指向章；一个章可包含多个文档。`chapters/sections/chunks` 仍是文档内部结构；检索引用带 `collection_title + material_title + section`。

### 0.1 知识库有两条摄入线

| 维度 | 基础学习材料 | 实时知识热点 |
|---|---|---|
| 从哪里来 | 用户上传 PDF / md / txt / HTML | 外部源：官方博客/文档、arXiv、GitHub Releases、用户提交的 URL |
| 用途 | 系统学习、讲解、测验、长期引用 | 保持时效、补充教材没覆盖的新内容 |
| 结构 | 一个 collection（文件夹）= 一章；章下可含多个文档；文档内标题成节 | 一篇文章 = 一章；标题下分节 |
| 生命周期 | 长期；用户删除/重导入才变 | 默认 90 天 TTL；过期退出索引 |
| 信任级别 | 最高（用户提供） | 按来源分层；永远标注来源和时间 |
| 检索地位 | 主 | 次；不能冒充教材 |
| 引用方式 | 材料 + 章 + 节 + 页码 | 标题 + URL + 发布时间 + 抓取时间 |

两条线**共用同一条解析 → 结构 → 切块 → embedding → 入库管线**，区别只在来源、信任、生命周期和检索权重。

### 0.2 一张图

```mermaid
flowchart TD
    subgraph BASE["基础学习材料"]
        B1["用户上传<br/>PDF / md / txt / HTML"] --> B2["文件校验<br/>类型/大小/哈希"]
    end

    subgraph HOT["实时知识热点"]
        H1["来源注册表<br/>官方/arXiv/GitHub/用户URL"] --> H2["定时发现 + 抓取<br/>RSS/API/页面"]
        H2 --> H3["快照 + 去重 + 相关性筛选"]
    end

    B2 --> S["原始快照<br/>先存后处理"]
    H3 --> S
    S --> P["解析<br/>文件 → 结构化块"]
    P --> T["结构识别<br/>章 → 节"]
    T --> C["切块<br/>节内 500-800 token"]
    C --> X["上下文增强<br/>标题路径 + 正文"]
    X --> E["Embedding<br/>bge-m3 1024 维"]
    E --> I["入库 + 双索引<br/>稠密 + 词法"]
    I --> Q{"质量门"}
    Q -->|"基础材料"| R1["ready<br/>长期可检索"]
    Q -->|"热点"| R2["active<br/>TTL 内可检索"]
    Q -->|"不合格"| F["failed / 降级<br/>可重试/人工复核"]
```

### 0.3 名词表

| 名词 | 人话解释 |
|---|---|
| 摄入（ingestion） | 从"一个文件/一个网页"到"能被检索的索引单元"的全过程 |
| 原始快照（snapshot） | 抓取或上传当时保存的原始内容，后面解析失败也不丢 |
| 解析（parse） | 把 PDF/HTML 变成按阅读顺序排列的标题、段落、表格、列表、代码块 |
| 章节结构（structure） | 哪一段属于哪一章、哪一节；引用和上下文都靠它 |
| chunk | 检索的最小文本单元；一个节可以切成多个 chunk |
| section | 引用与上下文的最小结构单元；chunk 的父块 |
| 父子块 | 检索命中 chunk，回答时展开 section，既准又不丢上下文 |
| embedding | 把文本变成向量，用相似度找相关内容 |
| 索引单元（IndexUnit） | 入库后供检索读取的一条 chunk 记录（含向量、词法、元数据） |
| 信任层级（trust tier） | 来源可信度分层；教材 > 官方 > 论文 > 媒体 |
| TTL | 热点内容的有效期；过期退出索引 |
| 覆盖率门（coverage gate） | 判断"材料到底讲没讲"的门槛，在检索文档里定义 |

## 1. 设计目标与原则

### 1.1 四个目标

1. **保真**：切块不改变原文；引用能回到原文；表格/列表/代码不被切碎。
2. **结构**：章、节、标题路径保留下来；引用到节，而不是只给一个孤立片段。
3. **可追溯**：每条内容知道从哪来、什么时候抓的、属于哪个来源、信任级别是多少。
4. **可更新**：文件更新、热点过期、来源删除，都能增量处理，不重建全库、不静默改引用。

### 1.2 六条设计原则

1. **先存原始内容，再处理**：任何解析/切块/embedding 失败，原始文件都还在，可重试。
2. **结构优先**：章/节边界是硬边界；切块只在节内切。
3. **父子块**：section 是父块（引用/上下文），chunk 是子块（检索）。
4. **原子块不拆**：表格、列表、代码块默认整体保留；超过硬上限才按行/项拆，并重复表头/列表标题。
5. **来源分层**：教材和热点分开存、分开标；热点永远带 URL 和时间，不能冒充教材。
6. **设计先行**：这份文档只回答"是什么、为什么、规则是什么"；API、DDL、代码属于工程阶段。

### 1.3 非目标（v1）

- OCR、扫描件、公式/图片结构化；
- 表格行列结构还原（表格只按纯文本抽取，见 §7.8）；
- 开放式全网爬虫；只允许"来源注册表"里的源；
- 一个 collection/章 包含多个文档；不支持一个文档拆多章；
- 在线查询时实时抓网页（热点是后台定时摄入，见 §10.5）；
- 自动改写教材内容、自动摘要替代原文。

## 2. 两类摄入对象

### 2.1 基础学习材料（用户上传）

- 格式：PDF / md / txt / HTML / PPTX。
- v1.1 实现：**md / html / txt / pptx**；PDF 仍接收，但 ingest 待接。
- 大小：PDF ≤30MB；文本类 md/txt/html ≤5MB；PPTX ≤100MB；≤40 文件/批；单文件流式落盘，不在内存聚合。
- 规模：约 40 章，分次、批量导入。
- 前提：文本型 PDF；扫描件拒绝（`UNSUPPORTED_SCANNED_PDF`）。
- 结构假设：**一个 collection（文件夹）= 一章，可含多个 document**；document 内部标题层级成节；章标题来自文件夹（可手改）。
- 信任：T0（用户提供），最高。
- 生命周期：长期；重导入/删除由用户触发。
- 引用：章（collection）→ 文档（material）→ 节（section）→ 页码（可选）。

### 2.2 实时知识热点（外部注入）

**定义**：与 `concept-map.yaml` 的 10 个概念节点相关、最近发布或更新的外部内容；每条必须有 URL、发布时间、抓取时间、来源层级。

**v1 状态**：不实现热点采集；`sources`、TTL、信任字段已在 schema 预留，后续单独接。

**它不是什么**：

- 不是"全网热搜"；是**学习域热点**（LLM、RAG、Agent、工具调用、记忆、评估等）。
- 不是教材；检索时权重低于基础材料，回答时必须标注"热点/外部来源"。
- 不是查询时现搜；是后台定时采集 + 注入，查询只读索引。

**来源类型（写在来源注册表里，不写死在代码里）**：

| 类型 | 例子 | 抓取方式 | 默认信任 |
|---|---|---|---|
| 官方博客/文档/Release | OpenAI、Anthropic、Google AI、Meta AI、Hugging Face、Ollama、vLLM | RSS / 页面 / GitHub API | T1 |
| 论文/预印本 | arXiv cs.AI / cs.CL / cs.IR | arXiv API | T2 |
| 高质量技术媒体 | 机器之心、量子位、The Batch 等 | RSS / 页面 | T3 |
| 用户提交 URL | 用户手动粘贴 | 单次抓取 | 按域名判定，默认 T3 |
| 社交/论坛 | X、Reddit、HN 评论 | **v1 不抓** | T4 不入库 |

**信任层级**：

- **T0**：用户上传的教材。
- **T1**：官方一手来源（官方文档、官方博客、官方 Release、作者预印本）。
- **T2**：同行评议/预印本（arXiv）。
- **T3**：高质量媒体/个人博客（需人工确认）。
- **T4**：社交平台/匿名内容（v1 不摄入）。

### 2.3 外部信息处理边界（必须遵守）

1. **只抓注册表里的源**；不开放任意 URL 爬取（用户手动提交的 URL 除外，单次、可见）。
2. **遵守 robots.txt 与站点 ToS**；带明确 User-Agent；限速 + 退避；不绕过登录、付费墙、CAPTCHA。
3. **不抓个人数据**；不抓需要登录才能看的内容；不抓明显侵权/盗版站点。
4. **版权**：本地个人学习用途；只保存检索所需的正文/片段与元数据；保留来源链接与署名；用户可删除；不对外分发。
5. **外部内容是"不可信数据"**：可能含提示词注入、广告、错误信息。摄入时只做文本抽取与清洗，**不执行任何指令**；检索时用分隔符包裹并标注来源（见检索文档）。
6. **热点必须标注**：标题、URL、发布者、发布时间、抓取时间、信任层级；回答引用时一起展示。
7. **可删除**：来源下线、用户删除、TTL 到期，都要能从索引移除，并保留最小审计记录。

### 2.4 热点来源注册表（设计）

每个来源一条记录：

```text
来源 id、名称、类型（rss/api/html/manual）、URL、信任层级、
语言、主题标签（node_id 列表）、抓取间隔、每日上限、
robots/ToS 备注、启用状态、最后成功/失败时间
```

规则：

- 新增来源默认**停用**，由用户确认后启用。
- 官方源可设"自动注入"；T2/T3 默认进"待审核队列"。
- 同一来源可绑定多个节点标签；标签只影响筛选，不影响内容。

### 2.5 热点的发现、筛选、注入

热点采集 agent 的角色（可观测流水线，不是开放式自主浏览）：

| 角色 | 职责 |
|---|---|
| Scout | 按来源注册表发现新条目（RSS/API/sitemap） |
| Curator | 去重、相关性筛选、信任分层、配额 |
| Fetcher | 抓取原始页面，遵守 robots/ToS/限速 |
| Parser | 解析为结构化块 |
| Reviewer | 质量/来源标签；低信任进人工审核 |
| Indexer | 切块、embedding、入库、TTL |

LLM 只用于可选的"相关性分类/摘要"，不参与抓取决策；所有步骤有日志、可重试、可暂停。

1. **发现**：按注册表的间隔拉取 RSS/Atom、站点 sitemap、官方 API、GitHub Releases、arXiv API；用户手动提交 URL 作为一次性来源。
2. **快照**：抓到什么先存什么（见 §4），记录 URL、发布时间、抓取时间、HTTP 状态、ETag/Last-Modified。
3. **去重**：URL 规范化 + 内容哈希 + 近重复聚类（见 §4.3）。
4. **相关性筛选**：用标题+摘要的 embedding 与 10 个节点的 `title + summary` 比较，取最高分；低于阈值不入库。可按节点设上限。
5. **质量筛选**：正文长度下限、语言、广告/导航文本比例、解析质量；不合格进失败队列，不硬塞。
6. **注入模式**：
   - T1 官方源：可自动注入；
   - T2/T3：进入"待审核"列表，用户确认后注入；
   - 用户手动 URL：立即抓取，预览后确认。
7. **配额**：每轮/每天设上限（例如每源每天 10 条、全局每天 20 条），避免热点淹没教材。
8. **过期**：默认 TTL 90 天；新鲜度半衰期 30 天；过期退出索引（见 §9.4）。
9. **晋升**：用户可把一条热点"加入教材"，转为长期材料；保留原始来源与抓取时间，信任层级不自动升为 T0。

**知识缺口闭环**：检索在 zero/partial coverage 时记录 `knowledge_gap`（query、node_id、时间）。热点采集器每天读取缺口，优先用缺口主题去官方源/arXiv 找内容；**仍然只在后台抓取，不在用户提问时现搜**。

## 3. 摄入总管线

### 3.1 阶段表

| # | 阶段 | 输入 | 输出 | 关键规则 | 失败怎么办 |
|---|---|---|---|---|---|
| 0 | 接收/发现 | 上传文件 / 来源条目 | 待处理任务 | 类型、大小、哈希、来源合法性 | 直接拒绝，返回明确错误码 |
| 1 | 原始快照 | 文件字节 / HTTP 响应 | `snapshot` + 元数据 | 先存后处理；内容寻址；记录时间/URL/ETag | 保存失败则任务失败，可重试 |
| 2 | 解析 | snapshot | `Document`（块序列） | 布局感知；保留阅读顺序；块类型 | 标记 failed；保留 snapshot；可重试 |
| 3 | 规范化 | 块序列 | 规范化文本 | Unicode NFC、换行、空白、编码 | 记录 warning；严重则 failed |
| 4 | 结构识别 | 规范化块 | 章/节树 | 大纲/字体/编号/段落回退 | 低置信度 → 降级 + 人工复核 |
| 5 | 切块 | 节 + 块 | chunks | 节内切；原子块；500-800 token | 单节失败不阻塞其他节；记录错误 |
| 6 | 上下文增强 | chunk | `embedding_text` | 标题路径 + 正文；不改原文 | 失败按 warning，不阻塞 |
| 7 | Embedding | embedding_text 列表 | 向量 | bge-m3；批量；事务外 | 失败重试一次；仍失败则整份 failed |
| 8 | 入库/索引 | chunks + 向量 | IndexUnit | 单事务写结构+chunk+向量；双索引 | 事务回滚；旧版本保留 |
| 9 | 质量门/发布 | IndexUnit | ready / active / failed | 长度、原子块、引用锚点、解析质量 | 降级或人工复核 |

### 3.2 两条泳道的差异

| 阶段 | 基础材料 | 热点 |
|---|---|---|
| 触发 | 用户上传/重导入 | 定时调度 + 用户手动 |
| 快照保留 | 长期（随材料） | TTL + 审计期 |
| 结构人工可改 | 是（章/节标题、合并节） | 否（v1 只读，可晋升为材料后再改） |
| 发布条件 | 解析+切块+embedding 全部成功 | 同上 + 相关性/信任/审核通过 |
| 检索权重 | 主 | 次（见检索文档） |

## 4. 原始内容：快照与去重

### 4.1 为什么先存原始内容

解析器可能升级、切块参数可能调整、embedding 模型可能更换。如果只存解析结果，重跑就要重新找文件；如果先存原始快照，任何阶段失败都能重试，满足"失败不丢文件"。

### 4.2 快照字段

```text
snapshot_id、内容哈希、mime、字节数、存储路径、
来源 URL / 上传文件名、HTTP 状态、ETag、Last-Modified、
发布时间（外部）、抓取时间、语言、来源 id、文档 id
```

### 4.3 去重

1. **URL 规范化**：去 tracking 参数、统一协议/域名大小写、去锚点。
2. **内容哈希**：正文/文件字节 SHA-256；相同内容只保留一份。
3. **近重复**：SimHash/MinHash；同一新闻被多家转载时聚成一簇，保留最高信任/最早发布的一条，其余记为 duplicate 链接。
4. **跨来源**：同一 URL 的更新产生新快照，不产生新文档；旧快照保留用于审计/TTL。

### 4.4 更新检测

- HTTP：优先 `ETag` / `Last-Modified`；没有则比内容哈希。
- 内容变了：新建快照，按 §9.3 做 chunk 级 diff；不是整篇重灌。
- 内容没变：只更新 `last_checked_at`，不重新 embedding。

### 4.5 失败隔离

- 单个来源失败不影响其他来源；单个文档失败不影响批次。
- 抓取失败：指数退避重试（最多 3 次），记录错误码；连续失败 N 次自动停用来源并提示用户。
- 解析失败：保留快照，文档 `failed`；用户可重试或删除。

## 5. 解析：把文件变成结构化块

### 5.1 中间表示

解析输出不是"一坨纯文本"，而是按阅读顺序排列的块：

```text
Document
  └── pages[]（PDF）或 blocks[]（md/html/txt）
        └── Block { type, text, level?, page?, bbox?, lang? }
```

块类型：`heading`、`paragraph`、`list`、`table`、`code`、`caption`、`quote`。

为什么要这层：结构识别、切块、表格/列表原子性、页码引用，都依赖块类型；直接对纯文本做正则，后面一定会返工。

### 5.2 PDF 解析

设计规则（不锁具体库；Day-0 实测）：

1. **布局感知**：优先用能保留阅读顺序、标题层级、表格区域的解析器（Docling 这一类），不要只用最基础的文本抽取。
2. **章标题**：PDF 大纲 → 首个标题行（字号/字重）→ 文件名。
3. **节标题**：大纲层级 → 字号/字重相对正文 → 编号规则（如 `2.2`、`（三）`）→ 段落回退。
4. **页眉/页脚/页码**：按"跨页重复行 + 位置"识别并删除；不要进入正文。
5. **跨页续句**：一页末尾没有句末标点、下一页开头是连续文本时，先拼接再成块。
6. **双栏**：按阅读顺序输出；Day-0 用样章验证，双栏错序则标记降级。
7. **表格**：识别为独立 `table` 块；v1 按纯文本抽取（见 §7.8），不还原行列。
8. **公式/图片**：忽略；图片若有可提取的 caption/alt 文本则保留。
9. **扫描件**：平均每页可提取字符低于阈值，或大比例页面无文本 → `UNSUPPORTED_SCANNED_PDF`，整份 failed。

### 5.3 md / html / txt

- **md**：按 `#` 标题层级；代码围栏、列表、表格识别为原子块；保留代码语言标记。
- **HTML**：先 sanitize（去 script/style/事件属性/隐藏元素），再按 h1-h6、p、li、table、pre 抽块；不远程抓取任何资源。
- **txt**：按空行分段；没有标题结构 → 章 = 文件名，节 = 段落分组（见 §6.3）。

### 5.4 清洗规则

1. 编码：检测 UTF-8 BOM / UTF-8 / GBK，统一转 UTF-8。
2. 规范化：Unicode NFC、CRLF→LF、去行尾空白、3+ 连续空行折叠为 2。
3. 去噪：页眉页脚、页码、导航、版权声明、广告；保留正文和必要的图表标题。
4. 断行修复：中文软换行（行尾无标点、下一行接续）合并；英文连字符按词典/规则处理（v1 保守处理）。
5. 不改变原文措辞：清洗只做格式，不做摘要/改写。

### 5.5 低质量判定

以下情况标记 `extraction_quality = degraded`，不直接失败但要在 UI 提示：

- 标题识别置信度低；
- 正文中表格/乱码/页眉页脚残留比例高；
- 双栏错序；
- 大量公式/图片导致正文缺失；
- 平均每页字符数异常低。

### 5.6 解析质量门

- 抽样人工检查（每批 10% 或至少 5 份）；
- 金标样例覆盖：正常正文、表格、双栏、页眉页脚、扫描件；
- 指标：标题识别准确率、正文召回率、表格完整性、页码锚点正确率。

## 6. 结构识别：章 → 节

### 6.1 基础材料

- **一个 collection（文件夹）= 一章**，章下可含多个 document；章标题来自文件夹/用户输入；document 内部 H1 作为文档标题，节来自 H2-H4；无法识别时按段落回退。
- **节**：document 内标题层级（md `##`、HTML `h2-h4`、PPTX 按 slide、编号规则）；无法识别时按段落分组回退。
- **heading_path**：例如 `05prompt工程 / Prompt Engineering 课堂笔记 / 提示词构成要素`；引用和 embedding 前缀都用它。
- **标题覆盖**：用户可改显示标题；身份计算仍用抽取标题路径（见 §7.6）。
- **页码**：节记录 `page_start/page_end`；引用可带页码。

### 6.2 热点文章

- 一篇文章 = 一章；标题 = 文章标题。
- 节 = 文章内 h2/h3 标题；没有标题则按段落分组。
- 热点不做人工结构调整（v1）；用户想改，先"晋升为教材"。

### 6.3 标题回退链

| 层级 | 优先 | 回退 1 | 回退 2 | 最后 |
|---|---|---|---|---|
| 章（collection） | 文件夹名 / 用户输入 | 文件夹名 | 未命名章 | 未命名章 |
| 文档（material） | 文件名 / md h1 / html h1 | 首个标题行 | 文件名 | 文件名 |
| 节 | md h2-h4 / html h2-h4 / PPTX slide | 字号≥正文 1.15 倍且加粗 | 编号规则 `^\d+(\.\d+)*` | 段落分组（"未命名节 1..N"） |

- 段落回退：按空行/段落聚合，每节约 500-800 token；不跨文档。
- 回退节支持重命名、相邻合并；拆分/插入 v1 不做。
- 一个文档多章：v1 不支持；检测到多个一级标题时记 `MULTI_CHAPTER_FILE` warning，只取首个作为文档标题。

### 6.4 结构身份

- **chapter id**：`ch_` + hash(`document_version_id + ordinal`)；v1 一个 document 一个内部 chapter，collection 才是用户可见的“章”，按 L1 版本隔离。
- **section id**：`sec_` + hash(`document_version_id + normalized_heading_path`)；段落回退用 `document_version_id + 正文哈希 + 顺序消歧`。
- **chunk id**：内容哈希（`material_id + heading_path + canonical_text + chunker_version + normalization_version`），**不含 document_version_id**；未变文本跨版本复用 ID/embedding。
- **同一标题重复**：追加 `#2`、`#3` 消歧后再算 ID。
- **标题覆盖**只影响展示，不影响 ID。

### 6.5 结构置信度

- `high`：大纲/明确标题层级；
- `medium`：字号/编号规则识别；
- `low`：段落回退。
- `low` 的材料在 UI 标"结构降级"，可手动重命名/合并；不影响检索，但引用粒度会变粗。

## 7. 切块：本文档的核心

### 7.1 切块要解决什么

1. **语义完整**：一个 chunk 读起来是一段完整的话，不是半句话。
2. **能检索**：chunk 里的信息足够回答一个具体问题。
3. **能引用**：知道它属于哪章哪节哪页，引用能回到原文。
4. **不超预算**：控制在 500-800 token；太大噪声多，太小上下文不足。

### 7.2 2026 年的共识与分歧（调研结论）

- **结构感知仍是最稳的默认**：2026 SIGIR 的《Beyond Chunk-Then-Embed》复现多种切块法后发现，简单的段落/结构切分在**库内检索**上不输甚至优于 LLM 引导切块；LLM 切块的优势主要在"单文档内找针"。我们的语料结构清晰，优先结构切分。
- **父子块是生产共识**：技术文档/手册普遍用 parent-child（小节/节做父块，较小 chunk 做子块），检索子块、展开父块；这正好匹配"引用到节"。
- **语义切块不是默认答案**：语义切块在复杂领域有价值，但成本高、结果依任务；简单结构切分在多数基准上够用。
- **晚切块（Late Chunking）不是万能**：2026 的复现显示它对库内检索有提升，但对单文档检索会下降；需要长上下文 embedding 模型。v1 不默认使用，留作实验。
- **上下文增强是确定收益**：Anthropic 的 Contextual Retrieval 给每个 chunk 加一段上下文再 embedding/BM25，top-20 检索失败率降低 35%（仅上下文 embedding）到 49%（+BM25），再加重排可到 67%。我们 v1 先用**免费的标题路径上下文**，不调用 LLM 生成上下文。
- **中文实践**：500-800 token、10-20% overlap、中文标点分隔、标题注入、最小 200 字符，是中文知识库的常见起点；最终参数要用本语料评测。

### 7.3 切块规则（按优先级执行）

1. **节边界是硬边界**：chunk 不跨节；跨节会破坏引用。
2. **原子块不拆**：表格、列表、代码块整体作为一个块；除非超过硬上限（1000 token），才按行/项拆，并重复表头/列表标题。
3. **目标 500-800 token**；硬上限 1000；最小 200（节本身更短除外）；尾部 <200 的 chunk 并入前一块。
4. **优先在段落边界切**；段落太大再在句子边界切；中文按 `。！？；` 和换行，避免在引号/括号内切。
5. **overlap 15%**（v3 锁定）：只在本节内、从前一块尾部按句子/段落取；不跨节。2026 有研究认为 overlap 收益不稳定，v1 先按 15%，用评测决定是否降到 10%。
6. **不以标题单独成块**：标题块并入其后的第一段；如果节只有标题+一句话，合成一个 chunk。
7. **不在句子中间断开**：除非单句超过硬上限；超长句在分句标点处切。
8. **保留原文**：v1 不做摘要/改写；chunk 正文就是原文的连续片段。
9. **重复内容去重**：同一节内相同文本块只保留一次；chunk 哈希重复则丢弃。

### 7.4 上下文增强（embedding_text）

每个 chunk 存两份文本：

- **display_text**：原文片段，用于展示和引用；
- **embedding_text**：标题路径 + 原文片段，用于 embedding 和词法索引。

示例：

```text
【材料】RAG 与知识库
【章】第 2 章 RAG 基础
【节】2.2 检索增强生成
【正文】
RAG 先从材料里检索相关片段，再把片段放进上下文……
```

为什么：

- 单独一句"检索质量取决于两个环节"离开标题就不知道在说什么；标题路径把上下文补回来。
- 这是确定性的、零 LLM 成本的上下文增强；Anthropic 式的 LLM 生成上下文留到 v2。
- 引用仍用 `display_text`，不把标题前缀混进原文。

### 7.5 Token 计数

- 需要一个**确定性、可版本化**的 tokenizer；中文按字符/子词计数，英文按词/子词。
- `chunker_version` 里记录 tokenizer 版本；tokenizer 变了就是新 chunker 版本，需要重新切块和重新校准。
- 500-800 是目标区间，不是精确值；硬上限 1000、下限 200 优先。
- Day-0 用 bge-m3/XLM-R tokenizer 校准"中文字符数 ≈ token 数"的偏差。

### 7.6 Chunk 身份

```text
chunk_id = hash(
  material_id + heading_path + canonical_text
  + chunker_version + normalization_version
)
```

- 文本不变、标题路径不变 → ID 不变；重导入可以复用旧 ID/embedding。
- 文本或标题路径变 → 新 ID；旧引用会失效，相关节点映射标 stale。
- 用户改显示标题不影响 ID（身份用抽取标题路径）。
- chunk 的 `content_hash` 存完整哈希，`chunk_id` 用前 24 hex 做可读 ID。

### 7.7 完整例子：一个节怎么切成 chunk

假设材料《RAG 与知识库》第 2 章 2.2 节，解析后的块如下（token 数为示意）：

| 块 | 类型 | 内容 | token |
|---|---|---|---|
| B1 | heading | 2.2 检索增强生成 | 8 |
| B2 | paragraph | RAG 先从材料里检索相关片段…… | 180 |
| B3 | paragraph | 检索质量取决于两个环节…… | 220 |
| B4 | paragraph | 一个常见误区是把整章塞进提示词…… | 240 |
| B5 | paragraph | 工程上通常按文档结构切分…… | 200 |
| B6 | table | 表 2-1 三种切块策略对比 | 260 |

**切块结果**：

| chunk | 包含块 | display_text（摘要） | token | 说明 |
|---|---|---|---|---|
| C1 | B1+B2+B3+B4 | 标题 + 前三段 | ~648 | 在段落边界收口 |
| C2 | B4 尾部 overlap + B5+B6 | 上一块尾部 15% + 后两段 + 表格 | ~550 | overlap 来自 B4 末尾，表格整体保留 |

**C1 的 embedding_text**：

```text
【材料】RAG 与知识库
【章】第 2 章 RAG 基础
【节】2.2 检索增强生成
【正文】
RAG 先从材料里检索相关片段，再把片段放进上下文，让模型基于片段回答，并给出引用。
检索质量取决于两个环节：chunk 切分是否保留了完整语义，embedding 是否能表达中文语义。
一个常见误区是把整章直接塞进提示词……
```

**引用怎么来**：回答引用 C1 时，引用信息是 `material=《RAG 与知识库》/ chapter=第2章/ section=2.2/ chunk_id=chk_.../ quote=C1 原文中的一段`；用户点引用打开 2.2 节并高亮 quote。

**C2 的表格**：表格按纯文本行保留，例如：

```text
表 2-1 三种切块策略对比
固定长度：实现简单；容易断句，引用定位差。
递归：按标题/段落切；通用默认，适合结构清晰的文档。
语义：按语义边界切；成本高，效果依任务，不适合作为 v1 默认。
```

### 7.8 特殊内容

| 内容 | v1 规则 | 理由 |
|---|---|---|
| 表格 | 整体作为一个 `table` 块；每行按纯文本行保留；≤1000 token 不拆；超限按行拆并重复表头 | 用户已定"纯文本抽取，不保结构"；但不能把表格切碎到无意义 |
| 列表 | 整体；超限在列表项之间拆，重复列表标题 | 保留列举完整性 |
| 代码 | 整体；超限按行拆；保留语言标记和代码围栏 | 代码跨行语义强 |
| 公式 | 保留解析出的纯文本；无法解析则标 degraded；不还原 LaTeX/结构 | 用户已定不做公式结构化 |
| 图片 | 忽略；保留可提取的 caption/alt 文本 | v1 不做多模态 |
| 跨页句 | 解析阶段先拼接；块记录 `page_start/page_end` | 避免半句话 |
| 页眉页脚/页码 | 解析阶段删除 | 避免污染 embedding |

### 7.9 不采用的做法（以及为什么）

| 做法 | 为什么 v1 不默认用 |
|---|---|
| 固定 512 token 切块 | 会切断节/段落，引用会漂移；作为对照基线可以测 |
| 纯语义切块（SemanticChunker） | 成本高、结果依任务；我们的结构已经足够清晰 |
| 晚切块（Late Chunking） | 2026 复现显示收益不一致；需要长上下文模型；留作 v2 实验 |
| LLM 引导切块 / agentic chunking | 成本与不确定性高；结构感知已够用 |
| 跨节合并 chunk | 引用粒度被破坏 |
| 自动摘要后再入库 | 丢失原文，引用不保真；v1 不做 |
| 把整章塞进上下文 | 成本/延迟高，模型容易忽略中间内容 |

### 7.10 切块质量检查

- 长度分布：目标区间内 ≥90%；无 >1000；除短节外无 <200。
- 边界：不以标题结尾、不在句子中间断开；同一节内 overlap 不重复成段。
- 原子性：表格/列表/代码块完整；表格拆行时表头重复。
- 去重：同节无重复 chunk；跨节重复内容保留但标记。
- 引用：每个 chunk 能定位到 section + 页码；quote 是原文子串。
- 人工抽样：每批材料抽 5-10 个 chunk 检查语义完整性。

## 8. 存储与索引设计

### 8.1 Embedding

- 模型：bge-m3，1024 维，多语言、中文友好；默认 via Ollama。
- 输入：`embedding_text`（标题路径 + 正文）。
- 归一化：写入前 L2 归一化；余弦相似度 = 点积。
- 批量：按 chunk 批处理；embedding 在数据库事务外完成。
- 版本：`model + dim + 归一化方式` 记录在 embedding 记录里；模型变化 → 重新 embedding（chunk ID 不变，除非 chunker 也变）。

### 8.2 索引单元（IndexUnit）

这是摄入交给检索的 **child（chunk）只读契约**；parent（section）契约与父子索引结构见 §8.3。

```text
chunk_id, parent_id (=section_id), root_id (=chapter_id),
document_id, document_kind (base|hotspot),
material_id / source_id,
chapter_id, section_id, heading_path,
document_version_id, document_version_no, version_is_current,
ordinal_in_parent, char_start, char_end,
display_text, embedding_text,
dense_vector, lexical_terms,
token_count, chunker_version, normalization_version,
page_start, page_end, language,
trust_tier, published_at, fetched_at, expires_at,
status (active|stale), content_hash
```

检索只依赖这些字段；不直接读解析器/切块器内部结构。这样摄入和检索可以分开开发、分开测试。

### 8.3 父子索引（Parent-Child Index）

**为什么需要**：只用 chunk 检索，命中精准但上下文容易碎；只用 section 检索，上下文完整但定位粗。父子索引把两者分开：

- **child（chunk）**：负责"找到"——小、可精确匹配；
- **parent（section）**：负责"讲清"——完整、可引用、可展开。

#### 8.3.1 层级

```text
root: document（materials，元数据/来源）
  └── parent L1: chapter（ChapterUnit）    ← 章级概览/检索入口
        └── parent L2: section（ParentUnit） ← 引用/上下文/覆盖率
              └── child: chunk（ChildUnit）  ← 稠密/词法检索
```

- chapter 与 section 都是可检索父级；chunk 是检索子级。
- 章向量 v1 = section 向量的 L2 归一化均值；节向量 = chunk 向量的 L2 归一化均值。
- 引用仍到节；章级用于"这一章讲什么/主题概览"和宽泛问题的入口。

#### 8.3.2 父记录（ChapterUnit / ParentUnit）

**ChapterUnit（章级父记录，可检索）**

```text
chapter_id, root_id (=chapter_id), document_id, document_kind,
document_version_id, document_version_no, version_is_current,
material_id, heading_path,
display_text (chapter canonical text span),
char_start, char_end, token_count,
section_ids[], section_count,
chapter_vector, status,
trust_tier, published_at, fetched_at, expires_at
```

- `section_ids`/`section_count` 是派生字段（由 `sections.chapter_id`），不单独存 JSON。
- `chapter_vector` 存 `chapter_embeddings`；v1 = section 向量的 L2 归一化均值。
- 章正文由 `document_versions.normalized_text` + `chapters.char_start/char_end` 派生。

**ParentUnit（节级父记录）**

```text
parent_id (=section_id), root_id (=chapter_id),
document_id, document_kind,
document_version_id, document_version_no, version_is_current,
parent_section_id, depth, char_start, char_end,
heading_path, display_text (section canonical text),
token_count, child_ids[], child_count,
parent_vector, version, content_hash,
status, trust_tier, published_at, fetched_at, expires_at
```

- `display_text` 是整节规范化文本（不含 chunk overlap 重复）。
- `child_ids` 按 `ordinal_in_parent` 排序，只包含 active child；这是查询派生字段，物理上由 `chunks.section_id` 派生（§8.8）。
- `parent_vector` 在 v1 用 child 向量的 L2 归一化均值；不额外调用 embedding。v2 再评估"整节文本单独 embedding"是否更好。
- `token_count` 按整节文本计，不是 child token 之和（overlap 会重复计算）。

#### 8.3.3 ChildUnit（子记录）

即 §8.2 的 IndexUnit，额外保证：

- `parent_id` 必填；一个 child 只能属于一个 parent；
- `root_id` 必填；
- `ordinal_in_parent` 从 0 递增。

#### 8.3.4 写入顺序与一致性

1. 先完成 parse → structure → chunk → embedding（全部在事务外）；
2. 计算 section 父记录：`display_text`、`child_ids`、`token_count`、`parent_vector`；
3. 计算 chapter 父记录：`display_text`、`section_ids`、`section_count`、`chapter_vector`（section 向量的 L2 归一化均值）；
4. 一个事务内写 child + section 父记录 + chapter 父记录；`sections.version` 递增；
5. 不变量：
   - 每个 child 恰好属于一个 section；
   - 每个 section 恰好属于一个 chapter；
   - `sections.child_ids` 与 active child 集合一一对应；
   - `chapters.section_ids` 与 `sections` 集合一一对应；
   - 没有无 child 的 section（除非显式空节占位）；没有无 section 的 chapter（除非显式空章）；
   - 没有无 parent 的 child/section；
   - `chapter_vector` 是 section 向量的函数，可重算。

#### 8.3.5 更新与重导入

- child 未变：保留 child ID/向量；section 的 child 集不变 → section 版本不动；chapter 的 section 集不变 → chapter 向量不动。
- child 新增/删除/变化：更新 section 的 `child_ids`/`parent_vector`/`sections.version`；section 集变化 → 重算 `chapter_vector`。
- section/chapter 文本变化（例如标题路径变了）：按 §7.6 处理 child ID；section/chapter 向量随文本/子集变化重算。
- 删除 chapter：级联删除 section/child；相关 node_mapping 标 stale；引用降级。
- 删除 section：级联删除 child；chapter 的 section 集变化 → 重算 chapter 向量。
- 删除 child：从 section 的 child_ids 移除；section 版本 +1；child 数量为 0 → section 删除；chapter 向量重算。

#### 8.3.6 存储形态

- 三个索引集合：`chapter_index`（chapter parent）、`section_index`（section parent）、`chunk_index`（child）。
- child 持有 `section_id` 外键；section 持有 `chapter_id`；`child_ids`/`section_ids` 由子表派生，不单独存 JSON（见 §8.8）。
- 更新以 child 为单位；section/chapter 是聚合视图；`section_embeddings`/`chapter_embeddings` 是派生向量。
- 热点与基础材料共用同一结构；TTL/信任/来源字段在 chapter/section/child 上都可读。

#### 8.3.7 检索怎么用（细节见检索文档）

- **v1 只实现 child-first**：检索 child → 按 section 聚合 → 展开 section；chapter 只作为引用/展示元数据。
- **section-first / chapter-first**：三级向量已存，但不在 v1 检索路径；后续按评测结果再加。
- **引用**：quote 来自 child；引用定位到 section（+ chapter/页码）。
- **覆盖率**：以 child 分数为主；section 分数用于选择上下文，不替代引用校验。

### 8.4 双索引

- **稠密索引**：bge-m3 向量，负责语义相似。
- **词法索引**：BM25/FTS5 或 bge-m3 sparse；负责中文术语、错误码、专有名词的精确匹配。
- 两者在检索侧融合（RRF）；摄入侧只负责生成并写入两种表示。
- 词法文本用 `embedding_text`（含标题路径），与 Anthropic Contextual BM25 的做法一致。
- 父子索引与双索引正交：parent/child 是层级，稠密/词法是表示；child 上同时写两种表示。

### 8.5 失败与升级

- embedding 失败：重试 1 次；仍失败则文档 `failed`，不产生半成品 ready。
- 模型升级：新模型/dim 写入新 embedding 版本；检索切换到新版本前做评测；旧版本保留回滚。
- 索引损坏：从 chunks + embedding_text 重建，不需要重新解析原文。

### 8.6 存储选型

**一句话**：单用户本地应用，用一个 SQLite 文件承载元数据、父子索引、向量和词法索引；原始文件放磁盘 artifacts；v1 不引入向量数据库。

#### 8.6.1 五层存储模型（L0-L5）

| 层 | 存什么 | 本设计的表 | 可变性 | 用途 |
|---|---|---|---|---|
| L0 原始快照 | 原始上传字节 / HTTP 响应体 | `artifacts`、`snapshots` | 不可变，追加 | 审计、重放、重解析 |
| L1 规范化文档 | 正文 + 结构树 + span | `document_versions`、`chapters`、`sections` | 按版本不可变 | 唯一正文事实、引用定位 |
| L2 Chunk 图 | Chapter / Section / Child + span + 关系 | `chapters`、`sections`、`chunks`、`chunk_edges` | 派生，可重建 | 检索与生成 |
| L3 向量 | Child embedding + 模型/版本 | `chunk_embeddings`、`section_embeddings`、`chapter_embeddings` | 派生，可重建 | 召回 |
| L4 溯源与策略 | Provenance / trust / freshness / review | `materials`、`sources`、`review_events`、`node_mappings`、`calibrations`、`knowledge_gaps` | 随状态变化/追加 | 过滤、标注、审计 |
| L5 运行记录 | Ingestion Run / index state | `ingest_runs`、`ingest_events`、`index_state` | 追加 | 观测、排障、重试 |

| 关注点 | 选择 | 理由 |
|---|---|---|
| 主库 | SQLite 单文件 `data/agent-skeleton.db`（当前） | 单用户、本地、事务、零运维；1-2k chunk 足够 |
| 并发 | WAL；单写多读 | 摄入串行写、检索只读；embedding 不占写事务 |
| 向量 | BLOB Float32 LE，L2 归一化 | 精确 cosine；v1 不上 ANN |
| 词法 | FTS5 + 预切中文 bigram | 补术语/错误码/专有名词召回 |
| 文件 | `data/artifacts/<hash 前2位>/<hash><ext>` | 内容寻址；DB 只存元数据 |
| 迁移 | `schema_version` + 备份 | 可回滚 |
| 访问 | `node:sqlite DatabaseSync` | 与当前 skeleton 一致 |

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
```

- 默认 DB：`data/agent-skeleton.db`（当前实现）；后续可迁移到 `data/app.db`，用 `AGENT_DB` 覆盖（待实现）。
- 单写者：ingest 队列串行写；检索用只读连接；WAL 允许读写并行。
- 不在日志里写材料正文；备份时先 `wal_checkpoint(TRUNCATE)`。

### 8.7 逻辑 schema（评审用，不是最终迁移脚本）

**概念 → 表**：document（基础材料/热点文章）= `materials` 行；parent = `sections`；child = `chunks`；child 向量 = `chunk_embeddings`；parent 向量 = `section_embeddings`。

| 表 | 作用 |
|---|---|
| `sources` | 热点来源注册表 |
| `artifacts` | 原始文件/快照字节（内容寻址） |
| `collections` | 章 / 文件夹；一个章可含多个 document |
| `materials` | 文档（基础材料 + 热点文章，`kind` 区分），`collection_id` 指向章 |
| `snapshots` | 每次上传/抓取的原始快照（L0，多版本） |
| `document_versions` | 规范化文档（L1，按版本不可变） |
| `chapters` | 章（v1 一个文件/文章一章，按版本） |
| `sections` | 节（parent，span 指向 L1 正文） |
| `chunks` | chunk（child，当前版本） |
| `chunk_edges` | chunk 关系（邻居/同节/表格/引用） |
| `chunk_embeddings` | child 向量（多 embedding version） |
| `section_embeddings` | section 父向量（多 embedding version） |
| `chapter_embeddings` | chapter 父向量（多 embedding version） |
| `chunk_fts` | 词法索引（FTS5） |
| `ingest_runs` | 导入/重导入任务（L5） |
| `ingest_events` | 导入阶段事件（L5，append-only） |
| `index_state` | active embedding/chunker/fts 版本 |
| `node_mappings` | section → 概念节点映射（L4） |
| `node_state` | 节点 mastery + chunk 缓存（v3 兼容） |
| `mastery_events` | mastery 历史 |
| `calibrations` | 检索/映射校准记录 |
| `review_events` | 审核/策略审计（L4，append-only） |
| `knowledge_gaps` | 检索缺口信号 |
| `schema_version` | 迁移版本 |

> 校验：该 schema 已在 Node 24 `node:sqlite` 内存库执行通过（DDL、视图、FTS5、触发器、部分唯一索引），并用样例数据验证 `child_unit`/`parent_unit` 与 FTS 同步（2026-12-09）。

```sql
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('rss','api','html','manual')),
  url TEXT NOT NULL,
  trust_tier TEXT NOT NULL CHECK (trust_tier IN ('T1','T2','T3')),
  language TEXT NOT NULL DEFAULT 'zh',
  topics_json TEXT NOT NULL DEFAULT '[]',
  fetch_interval_minutes INTEGER NOT NULL DEFAULT 360,
  daily_cap INTEGER NOT NULL DEFAULT 10,
  enabled INTEGER NOT NULL DEFAULT 0,
  license TEXT,
  robots_allowed INTEGER,
  robots_note TEXT,
  terms_note TEXT,
  last_checked_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  hash TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  mime TEXT,
  bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  source_folder TEXT,
  kind TEXT NOT NULL DEFAULT 'base' CHECK (kind IN ('base','hotspot')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_collections_folder
  ON collections(source_folder) WHERE source_folder IS NOT NULL;

CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('base','hotspot')),
  source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  collection_id TEXT REFERENCES collections(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  filename TEXT,
  canonical_url TEXT,
  format TEXT NOT NULL CHECK (format IN ('pdf','md','txt','html','pptx')),
  size_bytes INTEGER,
  text_chars INTEGER,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'pending','ready','failed',            -- base
    'candidate','active','expired','rejected' -- hotspot
  )),
  trust_tier TEXT NOT NULL DEFAULT 'T0' CHECK (trust_tier IN ('T0','T1','T2','T3')),
  published_at TEXT,
  fetched_at TEXT,
  expires_at TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  promoted INTEGER NOT NULL DEFAULT 0,
  last_verified_at TEXT,
  reviewed_at TEXT,
  review_note TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (kind = 'base' AND status IN ('pending','ready','failed') AND trust_tier = 'T0')
    OR
    (kind = 'hotspot' AND status IN ('candidate','active','expired','rejected','failed')
     AND trust_tier IN ('T1','T2','T3'))
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_materials_hash ON materials(content_hash);
CREATE INDEX IF NOT EXISTS ix_materials_kind_status ON materials(kind, status);
CREATE INDEX IF NOT EXISTS ix_materials_expires ON materials(expires_at);
CREATE INDEX IF NOT EXISTS ix_materials_collection ON materials(collection_id);

CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  artifact_hash TEXT NOT NULL REFERENCES artifacts(hash) ON DELETE RESTRICT,
  content_hash TEXT NOT NULL,
  source_url TEXT,
  http_headers_json TEXT,
  version_no INTEGER NOT NULL,
  supersedes_id TEXT REFERENCES snapshots(id),
  is_current INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,
  etag TEXT,
  last_modified TEXT,
  content_type TEXT,
  encoding TEXT,
  published_at TEXT,
  fetched_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (material_id, content_hash),
  UNIQUE (material_id, version_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_snapshots_current
  ON snapshots(material_id) WHERE is_current = 1;

-- L1：一次解析/规范化结果；ready 后不可改，重解析产生新版本
CREATE TABLE IF NOT EXISTS document_versions (
  id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE RESTRICT,
  supersedes_id TEXT REFERENCES document_versions(id),
  version_no INTEGER NOT NULL,
  normalized_text TEXT NOT NULL,
  normalized_text_hash TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  normalization_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('building','ready','failed','superseded')),
  is_current INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (material_id, version_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_document_versions_current
  ON document_versions(material_id) WHERE is_current = 1;

CREATE TABLE IF NOT EXISTS chapters (
  id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  document_version_id TEXT NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  title TEXT NOT NULL,
  title_override TEXT,
  heading_path TEXT NOT NULL,
  heading_source TEXT NOT NULL CHECK (heading_source IN ('outline','font','numbering','filename','paragraph','manual')),
  char_start INTEGER NOT NULL,
  char_end INTEGER NOT NULL,
  token_count INTEGER NOT NULL,
  page_start INTEGER,
  page_end INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (document_version_id, ordinal)
);
CREATE INDEX IF NOT EXISTS ix_chapters_version ON chapters(document_version_id, ordinal);
CREATE INDEX IF NOT EXISTS ix_chapters_material ON chapters(material_id, document_version_id);

-- parent（L1 结构树节点；正文在 document_versions.normalized_text，按 span 定位）
CREATE TABLE IF NOT EXISTS sections (
  id TEXT PRIMARY KEY,
  chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  document_version_id TEXT NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  parent_section_id TEXT REFERENCES sections(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  depth INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  title_override TEXT,
  heading_path TEXT NOT NULL,
  heading_source TEXT NOT NULL CHECK (heading_source IN ('outline','font','numbering','paragraph','manual')),
  extraction_quality TEXT NOT NULL DEFAULT 'normal' CHECK (extraction_quality IN ('normal','degraded')),
  char_start INTEGER NOT NULL,
  char_end INTEGER NOT NULL,
  text_hash TEXT NOT NULL,
  token_count INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stale')),
  page_start INTEGER,
  page_end INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (chapter_id, ordinal)
);
CREATE INDEX IF NOT EXISTS ix_sections_chapter ON sections(chapter_id, ordinal);
CREATE INDEX IF NOT EXISTS ix_sections_version ON sections(document_version_id, ordinal);
CREATE INDEX IF NOT EXISTS ix_sections_parent ON sections(parent_section_id);
CREATE INDEX IF NOT EXISTS ix_sections_status ON sections(status);

-- child（L2 当前版本；旧版本 chunk 可删，L1 可重建）
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
  document_version_id TEXT NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  char_start INTEGER NOT NULL,
  char_end INTEGER NOT NULL,
  text TEXT NOT NULL,
  embedding_text TEXT NOT NULL,
  terms TEXT NOT NULL DEFAULT '',          -- 预切中文 bigram + 英文术语，供 FTS5
  token_count INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  chunker_version TEXT NOT NULL,
  normalization_version TEXT NOT NULL,
  lexical_version TEXT NOT NULL,
  page_start INTEGER,
  page_end INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE (section_id, ordinal),
  UNIQUE (content_hash)
);
CREATE INDEX IF NOT EXISTS ix_chunks_section ON chunks(section_id, ordinal);
CREATE INDEX IF NOT EXISTS ix_chunks_version ON chunks(document_version_id, ordinal);

-- L2 关系边：邻居/同节/表格分片/引用
CREATE TABLE IF NOT EXISTS chunk_edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  to_chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK (relation IN ('next','prev','same_section','part_of_table','citation')),
  created_at TEXT NOT NULL,
  UNIQUE (from_chunk_id, to_chunk_id, relation)
);
CREATE INDEX IF NOT EXISTS ix_chunk_edges_from ON chunk_edges(from_chunk_id);
CREATE INDEX IF NOT EXISTS ix_chunk_edges_to ON chunk_edges(to_chunk_id);

CREATE TABLE IF NOT EXISTS chunk_embeddings (
  chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  embedding_version TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  source_text_hash TEXT NOT NULL,
  normalized INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stale')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (chunk_id, embedding_version)
);
CREATE INDEX IF NOT EXISTS ix_chunk_embeddings_model ON chunk_embeddings(model, dim, status);

CREATE TABLE IF NOT EXISTS section_embeddings (
  section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
  embedding_version TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('mean_child','section_text')),
  source_text_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stale')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (section_id, embedding_version)
);
CREATE INDEX IF NOT EXISTS ix_section_embeddings_model ON section_embeddings(model, dim, status);

CREATE TABLE IF NOT EXISTS chapter_embeddings (
  chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  embedding_version TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('mean_section','chapter_text')),
  source_text_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stale')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (chapter_id, embedding_version)
);
CREATE INDEX IF NOT EXISTS ix_chapter_embeddings_model ON chapter_embeddings(model, dim, status);

CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
  chunk_id UNINDEXED,
  terms,
  tokenize = 'unicode61'
);

CREATE TRIGGER IF NOT EXISTS chunk_fts_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunk_fts(chunk_id, terms) VALUES (new.id, new.terms);
END;
CREATE TRIGGER IF NOT EXISTS chunk_fts_ad AFTER DELETE ON chunks BEGIN
  DELETE FROM chunk_fts WHERE chunk_id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS chunk_fts_au AFTER UPDATE OF terms ON chunks BEGIN
  UPDATE chunk_fts SET terms = new.terms WHERE chunk_id = old.id;
END;

CREATE TABLE IF NOT EXISTS ingest_runs (
  id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  snapshot_id TEXT REFERENCES snapshots(id),
  document_version_id TEXT REFERENCES document_versions(id),
  kind TEXT NOT NULL CHECK (kind IN ('initial','reingest','hotspot','rechunk','reembed','reindex','rebuild')),
  status TEXT NOT NULL CHECK (status IN ('queued','running','ready','failed','canceled')),
  stage TEXT NOT NULL DEFAULT 'queued',
  progress_json TEXT NOT NULL DEFAULT '{}',
  stats_json TEXT NOT NULL DEFAULT '{}',
  error_code TEXT,
  error_message TEXT,
  retry_of TEXT REFERENCES ingest_runs(id),
  started_at TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ingest_runs_material ON ingest_runs(material_id, created_at);

-- L5：append-only 运行事件 + 索引状态
CREATE TABLE IF NOT EXISTS ingest_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES ingest_runs(id) ON DELETE CASCADE,
  stage TEXT,
  event TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ingest_events_run ON ingest_events(run_id, created_at);

CREATE TABLE IF NOT EXISTS index_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS node_mappings (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  section_id TEXT REFERENCES sections(id) ON DELETE SET NULL,
  material_id TEXT REFERENCES materials(id) ON DELETE SET NULL,
  heading_snapshot TEXT NOT NULL,
  score REAL NOT NULL,
  margin REAL,
  confidence REAL,
  source TEXT NOT NULL CHECK (source IN ('auto','manual','import')),
  status TEXT NOT NULL CHECK (status IN ('candidate','auto','confirmed','rejected','stale')),
  stale_reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  calibrated_at TEXT,
  labels_hash TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_node_mappings_active
  ON node_mappings(node_id, section_id)
  WHERE section_id IS NOT NULL AND status IN ('candidate','auto','confirmed');
CREATE INDEX IF NOT EXISTS ix_node_mappings_node ON node_mappings(node_id, status);

-- L4：审核/策略审计，append-only
CREATE TABLE IF NOT EXISTS review_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT,
  reason TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_review_events_entity ON review_events(entity_type, entity_id, created_at);

CREATE TABLE IF NOT EXISTS node_state (
  node_id TEXT PRIMARY KEY,
  material_chunks_json TEXT NOT NULL DEFAULT '[]',
  mastery INTEGER NOT NULL DEFAULT 0 CHECK (mastery BETWEEN 0 AND 5),
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mastery_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  mastery INTEGER NOT NULL CHECK (mastery BETWEEN 0 AND 5),
  source TEXT NOT NULL CHECK (source IN ('user','import')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS calibrations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('retrieval','mapping')),
  payload_json TEXT NOT NULL,
  labels_hash TEXT NOT NULL,
  calibrated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_gaps (
  id TEXT PRIMARY KEY,
  query TEXT NOT NULL,
  node_id TEXT,
  coverage TEXT NOT NULL CHECK (coverage IN ('partial','zero')),
  created_at TEXT NOT NULL,
  processed_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_knowledge_gaps_processed ON knowledge_gaps(processed_at, created_at);
```

### 8.8 父子索引怎么落表

- **L1**：`document_versions` → `chapters` → `sections`；`document_versions` 在 `ready` 后不可改，重解析产生新版本；`sections.char_start/char_end` 是归一化正文里的 span。
- **L2**：**parent = `sections` 行**；**child = `chunks` 行**，`chunks.section_id` 外键指向 parent；`chunks.char_start/char_end` 也是 L1 正文的 span，`chunks.text` 是物化后的片段。
- `chunks.char_start/char_end` 覆盖**含 overlap 的完整 chunk 文本**；必须满足 `substr(dv.normalized_text, char_start+1, char_end-char_start) = chunks.text`。
- **L0/L1 不可变**：snapshot 只追加（仅 `is_current` 可切换）；`document_versions` `ready` 后不改；重解析写新版本。
- `parent.child_ids` / `child_count` **不单独存 JSON**；由 `chunks` 按 `section_id` + `ordinal` 派生，避免两份数据不一致。
- `chunk_edges` 存 L2 关系（`next`/`prev`/`same_section`/`part_of_table`/`citation`），用于邻接扩展和表格分片。
- `parent_vector` 存 `section_embeddings`；`chapter_vector` 存 `chapter_embeddings`；`sections.version` 在 child 集变化时 +1，`chapter_embeddings` 在 section 集变化时重算。
- `root_id` = `chapters.id`；document_id = `materials.id`；`document_version_id` 贯穿 L1/L2，旧版本可作为审计/重放依据。
- 检索读三个视图（只含元数据；向量单独 join）：

```sql
CREATE VIEW IF NOT EXISTS child_unit AS
SELECT
  c.id AS chunk_id,
  s.id AS parent_id,
  s.id AS section_id,
  ch.id AS root_id,
  m.id AS document_id,
  m.kind AS document_kind,
  m.source_id,
  m.canonical_url,
  src.name AS publisher,
  ch.id AS chapter_id,
  c.document_version_id,
  dv.version_no AS document_version_no,
  dv.is_current AS version_is_current,
  dv.status AS version_status,
  s.heading_path,
  c.ordinal AS ordinal_in_parent,
  c.char_start, c.char_end,
  c.text AS display_text,
  c.embedding_text,
  c.token_count,
  c.page_start, c.page_end,
  c.chunker_version, c.normalization_version,
  s.status AS section_status,
  m.status AS material_status,
  m.trust_tier, m.published_at, m.fetched_at, m.expires_at
FROM chunks c
JOIN sections s ON s.id = c.section_id
JOIN chapters ch ON ch.id = s.chapter_id
JOIN materials m ON m.id = ch.material_id
JOIN document_versions dv ON dv.id = c.document_version_id
LEFT JOIN sources src ON src.id = m.source_id;

CREATE VIEW IF NOT EXISTS parent_unit AS
SELECT
  s.id AS parent_id,
  ch.id AS root_id,
  m.id AS document_id,
  m.kind AS document_kind,
  m.source_id,
  m.canonical_url,
  src.name AS publisher,
  ch.id AS chapter_id,
  s.document_version_id,
  dv.version_no AS document_version_no,
  dv.is_current AS version_is_current,
  dv.status AS version_status,
  s.parent_section_id,
  s.depth,
  s.heading_path,
  substr(dv.normalized_text, s.char_start + 1, s.char_end - s.char_start) AS display_text,
  s.char_start, s.char_end,
  s.token_count,
  s.version,
  s.status AS section_status,
  (SELECT COUNT(*) FROM chunks c WHERE c.section_id = s.id) AS child_count,
  m.status AS material_status,
  m.trust_tier, m.published_at, m.fetched_at, m.expires_at
FROM sections s
JOIN chapters ch ON ch.id = s.chapter_id
JOIN materials m ON m.id = ch.material_id
JOIN document_versions dv ON dv.id = s.document_version_id
LEFT JOIN sources src ON src.id = m.source_id;

CREATE VIEW IF NOT EXISTS chapter_unit AS
SELECT
  ch.id AS chapter_id,
  ch.id AS root_id,
  m.id AS document_id,
  m.kind AS document_kind,
  m.source_id,
  m.canonical_url,
  src.name AS publisher,
  ch.document_version_id,
  dv.version_no AS document_version_no,
  dv.is_current AS version_is_current,
  dv.status AS version_status,
  ch.material_id,
  ch.heading_path,
  substr(dv.normalized_text, ch.char_start + 1, ch.char_end - ch.char_start) AS display_text,
  ch.char_start, ch.char_end,
  ch.token_count,
  (SELECT COUNT(*) FROM sections s WHERE s.chapter_id = ch.id) AS section_count,
  m.status AS material_status,
  m.trust_tier, m.published_at, m.fetched_at, m.expires_at
FROM chapters ch
JOIN materials m ON m.id = ch.material_id
JOIN document_versions dv ON dv.id = ch.document_version_id
LEFT JOIN sources src ON src.id = m.source_id;
```

- 一致性由外键 + 写入事务保证：没有无 parent 的 child；`parent_unit.child_count` 与 `chunks` 行数一致；删除 child 时同事务更新 `sections.version`。
- `node_state.material_chunks_json` 是 v3 兼容缓存；检索的节点范围优先直接 join `node_mappings` → `chunks`（见 §8.10），缓存可重建。

### 8.9 向量、词法、文件存储

**向量**

- 格式：Float32 little-endian BLOB；1024 维；写入前 L2 归一化（余弦 = 点积）。
- 复合主键 `(chunk_id, embedding_version)` / `(section_id, embedding_version)`；`embedding_version` 绑定 `model + dim + 输入文本 hash`，允许模型升级期间新旧向量并存。
- `status` 标记 active/stale；`index_state` 记录当前 active 的 `embedding_version`、model、dim、chunker_version、fts_version；评测通过后切换，失败可回滚。
- section 向量 v1 用 `mean_child`（child 向量的 L2 归一化均值）；chapter 向量 v1 用 `mean_section`（section 向量的 L2 归一化均值）。v2 可评测 `section_text`/`chapter_text` 单独 embedding。
- 查询时把 active `embedding_version` 的向量加载到内存缓存（1-2k × 4KB ≈ 4-8MB），摄入/重导入后按 version/material 失效。
- `index_state` 典型键：`active_embedding_version`、`active_model`、`active_dim`、`active_chunker_version`、`fts_version`、`last_rebuild_at`、`last_ingest_at`。
- Ollama `keep_alive` 默认 5m；空闲后首查会重新加载（本机 cold load ≈2.9s）。运行时设 `OLLAMA_KEEP_ALIVE=30m`，或应用启动 warmup，避免首问超预算。

**词法**

- `chunks.terms` 在摄入时预切：中文 bigram + 英文/数字 token；`lexical_version` 记录切法版本。
- `chunk_fts` 是 FTS5 镜像，由触发器保持同步；检索用 `MATCH` + BM25。
- 中文不依赖 FTS5 自带分词：bigram 预切后用空格分隔，`unicode61` 只按空格切。
- FTS5 不可用时降级为内存词法打分（1-2k chunk 可接受）。

**文件**

- `artifacts` 以内容哈希寻址：`data/artifacts/<hash 前2位>/<hash><ext>`；DB 只存 path/mime/bytes。
- `snapshots` 把每次上传/抓取与 artifact 关联；同一内容只存一份字节。
- 基础材料 artifact 长期保留；热点 artifact 按 TTL + 30 天审计期清理；无 snapshot 引用的 artifact 由 GC 删除。
- 删除 material 级联 snapshots；artifact 只有在无引用时才删。

### 8.10 查询模式与索引

**child 候选（检索主查询）**：

```sql
SELECT cu.chunk_id, ce.vector
FROM child_unit cu
JOIN chunk_embeddings ce
  ON ce.chunk_id = cu.chunk_id
 AND ce.embedding_version = :embedding_version
 AND ce.model = :model
 AND ce.dim = :dim
 AND ce.status = 'active'
WHERE cu.section_status = 'active'
  AND cu.version_status = 'ready'
  AND cu.version_is_current = 1
  AND (
    (cu.document_kind = 'base'    AND cu.material_status = 'ready')
 OR (cu.document_kind = 'hotspot' AND cu.material_status = 'active')
  )
  AND (cu.expires_at IS NULL OR cu.expires_at > :now);
```

**parent 展开**：

```sql
SELECT id, ordinal, text, page_start, page_end
FROM chunks
WHERE section_id = :parent_id
ORDER BY ordinal;
```

**节点范围（不依赖 JSON 缓存）**：

```sql
SELECT DISTINCT c.id
FROM node_mappings nm
JOIN chunks c ON c.section_id = nm.section_id
JOIN sections s ON s.id = c.section_id
JOIN chapters ch ON ch.id = s.chapter_id
JOIN document_versions dv ON dv.id = s.document_version_id
JOIN materials m ON m.id = ch.material_id
WHERE nm.node_id = :node_id
  AND nm.status IN ('auto','confirmed')
  AND s.status = 'active'
  AND dv.status = 'ready' AND dv.is_current = 1
  AND m.status = 'ready';
```

**section-first 候选**：

```sql
SELECT pu.parent_id, se.vector
FROM parent_unit pu
JOIN section_embeddings se
  ON se.section_id = pu.parent_id
 AND se.embedding_version = :embedding_version
 AND se.model = :model
 AND se.dim = :dim
 AND se.status = 'active'
WHERE pu.section_status = 'active'
  AND pu.version_status = 'ready'
  AND pu.version_is_current = 1
  AND (
    (pu.document_kind = 'base'    AND pu.material_status = 'ready')
 OR (pu.document_kind = 'hotspot' AND pu.material_status = 'active')
  )
  AND (pu.expires_at IS NULL OR pu.expires_at > :now);
```

**chapter-first 候选**：

```sql
SELECT cu.chapter_id, ce.vector
FROM chapter_unit cu
JOIN chapter_embeddings ce
  ON ce.chapter_id = cu.chapter_id
 AND ce.embedding_version = :embedding_version
 AND ce.model = :model
 AND ce.dim = :dim
 AND ce.status = 'active'
WHERE cu.version_status = 'ready'
  AND cu.version_is_current = 1
  AND (
    (cu.document_kind = 'base'    AND cu.material_status = 'ready')
 OR (cu.document_kind = 'hotspot' AND cu.material_status = 'active')
  )
  AND (cu.expires_at IS NULL OR cu.expires_at > :now);
```

关键索引：

- `ux_materials_hash`、`ix_materials_kind_status`、`ix_materials_expires`；
- `ux_snapshots_current`（每材料一个 current 快照）、`ux_document_versions_current`（每材料一个 current 版本）；
- `ix_chapters_version`、`ix_sections_version`、`ix_sections_parent`、`ix_sections_status`；
- `ix_chunks_section`、`ix_chunks_version`、`ux_chunks_hash`；
- `ix_chunk_edges_from`、`ix_chunk_edges_to`；
- `ix_chunk_embeddings_model(model, dim, status)`、`ix_section_embeddings_model(model, dim, status)`、`ix_chapter_embeddings_model(model, dim, status)`；
- `ix_node_mappings_node`、`ux_node_mappings_active`；
- `ix_ingest_runs_material`、`ix_ingest_events_run`、`ix_knowledge_gaps_processed`；
- `chunk_fts` 由 FTS5 自带索引；`index_state` 是 KV，主键查询。

查询注意：

- 先按 material 状态/过期过滤，再加载向量；避免把过期热点载入内存。
- 节点范围优先；全局范围才扫描全部 active child。
- 1-2k chunk 精确 cosine 在内存做；>5k 或 p50 >50ms 再评估 sqlite-vec adapter。

### 8.11 事务、迁移、容量、保留

**事务边界（按 L0-L5）**

1. **L0**：先写 artifact + snapshot；snapshot 不可变，只追加。
2. **L1**：parse/normalize/structure 在事务外；`document_versions` 以 `building` 写入，`ready` 后不可改；新版本与旧版本通过 `is_current`/`superseded` 切换。
3. **L2/L3**：chunk/embedding 在事务外；未变 chunk 更新 section/version 引用并保留 embedding；变化/消失的 chunk 删除；一个事务写当前版本的 chapters/sections/chunks/chunk_edges/chunk_embeddings/section_embeddings/chapter_embeddings，更新 `sections.version` 并重算 chapter 向量，把受影响 node_mappings 标 stale；旧 L2/L3 不保留（L1 可重建）。
4. **L4**：审核/映射/信任状态变化写 `review_events`（append-only），不覆盖历史。
5. **L5**：`ingest_runs` 记当前状态，`ingest_events` append-only 记阶段事件；`index_state` 记录 active embedding/chunker/fts 版本。
6. **失败回滚**：新版本 `failed`，旧 current 版本仍可用；embedding 幂等键 `(chunk_id, embedding_version)`。

**迁移（v0 skeleton → v1）**

1. 备份 `data/agent-skeleton.db`；`wal_checkpoint(TRUNCATE)`。
2. 建 v1 表；重建 `materials`（旧表 `format` CHECK 只有 md/html，且无 kind/trust 字段）；创建 `document_versions`、`chapters`、`sections`、`chunks`、`chunk_edges`、`review_events`、`ingest_events`、`index_state` 等。
3. 旧 `materials` 字段映射：
   - `stored_path` → `artifacts` + `snapshots`（`version_no=1`、`is_current=1`）；
   - `htm` → `html`；
   - base 的 `ready` → `pending`（它们还没有 chunk/embedding），`pending`/`failed` 保持；
   - `kind='base'`，`trust_tier='T0'`。
4. v0 没有 L1 正文/结构：**不伪造** `document_versions`；为每个 base material 创建 `ingest_runs(queued)`，首次 ingest 生成 L1 版本和 L2/L3。
5. 迁移后 `index_state` 写入 active embedding/chunker/fts 版本；`schema_version = 1`。
6. 旧 agent 表不动；迁移失败回滚到备份。
7. 迁移测试：空库、已有 md、已有 PDF、重复哈希、迁移后检索可用、旧版本可回放。

**容量估算（40 章 + 热点）**

| 项 | 量级 |
|---|---|
| sections | 约 500-1500 |
| chunks | 约 1-2k（基础）+ 1-1.5k（热点，TTL 内） |
| child 向量 | 4KB/条 → 8-14MB |
| section 向量 | 4KB/节 → 2-6MB |
| chapter 向量 | 4KB/章 → <1MB |
| 正文/元数据 | 约 20-50MB |
| DB 总量 | <100MB；内存缓存 12-20MB |

**保留与清理（按层）**

- **L0 snapshots**：基础材料保留 current + 上一版 30 天；热点 TTL + 30 天审计；不可静默覆盖。
- **L1 document_versions**：current 长期；superseded 版本保留 30 天用于审计/重放，之后清理 `normalized_text`（不长期保留旧全文）。
- **L2 chunks/chunk_edges**：只保留 current 版本；旧版本可删除，需要时从 L1 重建。
- **L3 embeddings**：active `embedding_version` 长期；stale 版本保留 30 天用于回滚。
- **L4**：materials/sources/calibrations 长期；review_events 30 天；stale node_mappings 30 天。
- **L5**：ingest_runs/ingest_events 30 天；index_state 长期。
- **artifacts**：无 snapshot 引用即 GC；热点过期后清理正文，保留元数据。

**备份/恢复**

- 备份：WAL checkpoint → 复制 DB + `concept-map.yaml` + artifact 清单；恢复时停服、替换 DB/artifacts、重启。
- 不在日志/备份文件名里暴露材料正文；DB 文件权限仅本地用户。

## 9. 入库与生命周期

> 本节讲生命周期/事务语义；权威表结构以 §8.7 为准。概念上的 document（基础材料或热点文章）在存储里是 `materials` 行。

### 9.1 实体关系

```text
source（热点注册表）
  └── collection（章 / 文件夹；一个章可含多个文档）
        └── document（基础材料或热点文章，存储为 materials 行）
              ├── snapshot（L0 原始内容，多版本，不可变）
              ├── document_version（L1 规范化文档，按版本不可变）
              │     ├── chapter（文档内部章根）
              │     │     ├── chapter_embedding（L3 章向量）
              │     │     └── section（父级，span 指向 L1 正文）
              │     │           ├── section_embedding（L3 节向量）
              │     │           └── chunk（child，span + 物化文本）
              │     │                 ├── chunk_edges（L2 关系）
              │     │                 └── chunk_embedding（L3）
              ├── ingest_run（L5）→ ingest_events（append-only）
              └── node_mapping（L4）
```

### 9.2 基础材料 vs 热点的字段差异

| 字段 | 基础材料 | 热点 |
|---|---|---|
| `kind`（document_kind） | base | hotspot |
| `source_id` | 无（用户上传） | 来源注册表 id |
| `collection_id` | 章 / 文件夹 id（一个章可含多个文档） | 章 / 文件夹 id |
| `trust_tier` | T0 | T1/T2/T3 |
| `canonical_url` | 无 | 有 |
| `published_at` | 可选（PDF 内日期） | 必须有 |
| `fetched_at` | 上传时间 | 抓取时间 |
| `expires_at` | 无 | published_at + TTL |
| `pinned` | 不适用 | 用户可钉住 |
| `promoted` | 不适用 | 用户可晋升为 base |

### 9.3 版本与重导入

**基础材料更新**（重新上传/重新解析）：

1. 新文件写 L0 `snapshot`（`version_no+1`，暂不切换 current）。
2. parse/normalize → 新 `document_version`（`building`）；chapters/sections 按新版本生成，span 指向新 `normalized_text`。
3. chunk/embedding 在事务外完成；按 chunk ID/内容哈希与当前版本 diff：未变 chunk 复用 ID/embedding；新增 chunk 生成；消失 chunk 删除。
4. 一个事务内：删除变化/消失的 chunk 及其 edges/embeddings；未变 chunk 更新 `section_id`/`document_version_id` 并保留 embedding；写入新 chunk/edges + L1 结构 + `sections.version`；重算 section/chapter 向量；把受影响 `node_mappings` 标 stale；切换 snapshot/document_version 的 `is_current`。
5. 旧 L1 版本标 `superseded`，保留 30 天用于审计/重放；旧 L2/L3 不保留（需要时从 L1 重建）；不长期保留旧全文。
6. 失败：新版本 `failed`，旧 current 保持可用；新快照/版本成为孤儿，由 GC 清理。
7. 手动结构编辑与 `force` 规则不变。

**热点更新**（同一 URL 内容变化）：

1. 新 snapshot + document_version；diff 同上。
2. 旧引用按 `document_version_id + snapshot_id + fetched_at` 保留审计；UI 提示"内容已更新"。
3. 旧版本保留到 TTL/审计期结束，再清理正文，只留元数据。

### 9.4 删除、过期、晋升

- **删除基础材料**：删 snapshots/document_versions/chapters/sections/chunks/edges/embeddings；节点映射标 stale；UI 立即消失。
- **热点过期**：`expires_at` 到期 → chunk/embedding 退出索引；文档保留元数据 30 天；用户可续期/钉住/晋升。
- **晋升为教材**：document_kind 改 base；信任层级保留原始来源（不冒充 T0）；TTL 取消；进入长期引用。
- **来源停用**：不再抓取；已入库热点按 TTL 自然过期；用户可批量清理。
- **删除传播**：任何删除都要从检索索引移除；引用历史保留最小快照（标题/URL/时间），不保留全文。

### 9.5 事务与幂等

- 解析/切块/embedding 在事务外；最终写 `document_version` + chapters/sections + current chunks/edges + embeddings 在一个同步事务内。
- 幂等键：material_id + snapshot 内容哈希 + parser/normalization/chunker 版本；重试不产生重复版本/chunk。
- embedding 幂等：`(chunk_id, embedding_version)` 已存在则跳过。
- 进程重启：`running` 的 ingest_run 改回 `queued`，已完成的阶段跳过；L0/L1 已写入的版本可复用。

### 9.6 节点映射（section → node）

- 每个 section 与该节 chunk 向量的均值（归一化）作为 section 向量；与 10 个节点的 `title + summary` 向量比较。
- 每个节点取 top-8 section 候选；低于候选阈值不入队。
- 高置信度自动接受：`score ≥ t_auto` 且 `margin = top1 - top2 ≥ m_min`，且校准已启用；否则人工复核。
- 校准前全部人工确认；复核结果作为标签，校准后启用自动接受。
- 映射状态：candidate / auto / confirmed / rejected / stale；stale 不参与 `node_state` 重建。
- 重导入导致节变化 → 映射 stale；不静默改指向。
- `node_state.material_chunks_json` 是派生缓存：确认/自动接受的 section 展开成 chunk IDs；revision 递增。
- 映射只影响检索范围，不改 mastery；mastery 仍由用户手动标（v3 INV-4）。

## 10. 编排

### 10.1 队列与优先级

- **基础材料队列**：用户上传/重导入；优先级高。
- **热点队列**：后台采集；优先级低；基础材料繁忙时可暂停。
- 并发：解析（IO 密集）可 2 个；embedding（CPU 密集）1 个，避免 16GB 机器被吃满。
- 背压：队列上限 + 过期热点先丢弃/降级，不无限堆积。

### 10.2 状态机

```text
queued → running(stage) → ready
                ├── failed（可重试）
                └── canceled（用户取消/删除）
stage: fetch → extract → normalize → structure → chunk → embed → index
```

- `materials.status`（基础材料）：pending / ready / failed；`ingest_run` 记录细阶段。
- 热点文档：candidate / active / expired / failed / rejected。

### 10.3 重试、超时、退避

| 阶段 | 超时 | 重试 | 失败后 |
|---|---|---|---|
| 抓取 | 15s | 3 次，指数退避 | 记录错误；连续失败停用来源 |
| 解析 | 60s/文件 | 1 次 | 保留快照，标 failed |
| 切块 | 30s/文件 | 1 次 | 标 failed；不写半成品 |
| Embedding | 120s/批 | 1 次 | 整份 failed；可重试 |
| 入库 | 30s | 1 次（事务回滚后） | 标 failed；旧版本保留 |

### 10.4 人工门

- 结构置信度 `low`：UI 提示，可重命名/合并后再发布。
- 热点 T2/T3：默认待审核；用户确认后注入。
- 映射：高置信度自动；低置信度/stale 进复核队列。
- 解析质量 `degraded`：提示用户，但不阻塞检索（引用粒度可能变粗）。

### 10.5 调度

- 基础材料：事件驱动（上传/重导入）。
- 热点：每 6 小时一轮（可配置）；每个源独立间隔；ETag/Last-Modified；每日上限。
- TTL 清理：每天一次；过期热点退出索引；审计元数据保留 30 天。
- 知识缺口：每天读取 `knowledge_gap`，优先补充缺口主题；不在查询时抓取。

### 10.6 观测

- 每阶段耗时、成功率、失败码、队列深度。
- 每份文档的 ingest_run 记录：阶段、进度、统计（页数/节数/chunk 数/token 数）、错误。
- 热点：抓取量、去重量、相关性通过率、过期量、来源失败率。
- 检索侧可读取 `status/expires_at/trust_tier`，不需要知道摄入内部实现。

## 11. 质量与评测（摄入）

### 11.1 指标

| 维度 | 指标 | 目标 |
|---|---|---|
| 解析 | 标题识别准确率、正文召回率、表格完整性、页码锚点正确率 | 金标样本 ≥95% |
| 切块 | 长度合规率、句子完整率、原子块完整率、重复率 | ≥95% / ≥98% / 100% / <1% |
| Embedding | 覆盖率（ready chunk 有向量）、失败率 | 100% / <1% |
| 导入 | 首次成功率、平均耗时、重试率 | 文本材料 ≥95% |
| 重导入 | 未变 chunk ID 保留率、变化节 stale 正确率 | 100% / 100% |
| 父子索引 | `child_ids` 与 active child 一致、无孤儿 child/parent | 100% |
| 热点 | 相关性抽样准确率、重复率、过期清理率、来源多样性 | ≥80% / <5% / 100% / 有记录 |

### 11.2 金标集

- 40 章基础材料（或代表性的 5-10 章）；
- 5 类 PDF：正常正文、表格、双栏、页眉页脚、扫描件（应拒绝）；
- 20 条热点：官方博客、arXiv、GitHub Release、媒体各若干；
- 每条标注：章/节、关键 chunk、页码、期望引用。

### 11.3 验收（摄入）

| ID | 验收 | 通过标准 |
|---|---|---|
| IN-AC-1 | 40 章批量导入 | 文本型材料 ≥95% 首次 ready；失败可定位/重试 |
| IN-AC-2 | 结构 | 章/节树、标题路径、页码正确；回退节可见 |
| IN-AC-3 | 切块 | 无跨节、无断句、表格/列表/代码完整；参数可复现 |
| IN-AC-4 | 引用锚点 | 每个 chunk 可定位 section/page；quote 是原文子串 |
| IN-AC-5 | 重导入 | 未变 chunk ID 保留；变化节映射 stale；无旧全文 |
| IN-AC-6 | 热点 | 来源注册、去重、相关性筛选、TTL、审核可用；过期退出索引 |
| IN-AC-7 | 失败隔离 | 单文件/单源失败不影响批次；原始快照保留 |
| IN-AC-8 | 解耦 | 检索只依赖 ChildUnit/ParentUnit；摄入可独立测试 |
| IN-AC-9 | 三级索引 | `chapters.section_ids`/`sections.child_ids` 与 active 子级一致；section/chapter expansion 可用；chapter-first/section-first 可测 |

### 11.4 失败分类（UI 可读）

`UNSUPPORTED_TYPE`、`EMPTY_FILE`、`TOO_LARGE`、`TOO_MANY_FILES`、`MATERIAL_DUPLICATE`、`UNSUPPORTED_SCANNED_PDF`、`PDF_TEXT_EMPTY`、`PDF_PARSE_FAILED`、`STRUCTURE_LOW_CONFIDENCE`、`TABLE_DEGRADED`、`EMBEDDING_UNAVAILABLE`、`MATERIAL_MANUAL_EDITS`、`SOURCE_BLOCKED`、`ROBOTS_DISALLOWED`、`SOURCE_FETCH_FAILED`、`HOTSPOT_IRRELEVANT`、`HOTSPOT_REJECTED`。

## 12. 与检索的边界

### 12.1 摄入保证

- 只把 `status=active` 且未过期的 ChildUnit（IndexUnit）/ParentUnit 交给检索；
- 每条 unit 有稳定 `chunk_id`、父 section、标题路径、来源、时间、信任层级；
- 删除/过期/stale 会反映在索引状态里；
- 基础材料与热点用 `document_kind` 区分。

### 12.2 检索负责

- 查询理解、候选生成、融合、重排；
- 基础材料 vs 热点的权重、时效衰减；
- 覆盖率门、引用选择、上下文组装；
- 检索侧不需要知道解析器、切块器、抓取器细节。

### 12.3 解耦方式

- **摄入测试**：用假 embedding provider + 内存索引，验证解析/结构/切块/入库。
- **检索测试**：用固定的 IndexUnit fixture，验证查询/排序/覆盖率/引用。
- 两边只共享 IndexUnit 契约和 `concept-map.yaml`。

## 13. Day-0 与开放问题

### 13.1 Day-0 验证（不锁库版本）

1. **PDF 解析器**：用 5 类样章对比 2-3 个解析器，记录标题/阅读顺序/表格/双栏/页眉页脚质量。
2. **Tokenizer**：确定确定性 tokenizer；测中文字符数与 token 数偏差；写入 `chunker_version`。
3. **bge-m3**：安装 Ollama + `ollama pull bge-m3`；测 query embedding 与批量吞吐；确认 150ms 检索预算。
4. **切块参数**：500-800/15% 与 500-800/10%、512 固定做 A/B；看引用准确率与召回。
5. **热点源**：确定前 5 个来源、信任层级、抓取间隔、每日上限。
6. **TTL/审核**：90 天 TTL、T2/T3 待审核是否合适。

**Preflight 结果（2026-12-09，本机）**

| 检查 | 结果 | 结论 |
|---|---|---|
| Node | v24.21.0 | OK |
| `node:sqlite` FTS5 / JSON1 | 内存库验证通过 | OK |
| 内存 / 磁盘 | 15.7GB / F: 191GB 可用 | OK |
| winget | v1.30.310 | 可用于安装 Ollama |
| Ollama binary / service | 0.40.21 已安装，`127.0.0.1:11434` 运行中 | OK |
| bge-m3 | `bge-m3:latest`，F16，1.2GB，1024d，8192 ctx | OK |
| Embedding env | 已补本地 `.env`（`OLLAMA_HOST` / `EMBEDDING_MODEL` / `EMBEDDING_DIM`） | OK |
| 当前 DB | `data/agent-skeleton.db`；WAL；`schema_version=1`；本地测试 `materials=1` | OK（本地测试数据可删） |
| 分支 | `feat/rag` 已合并 `main`（`92b5ce5`） | OK |
| 设计文档 | 已提交 `0a656c3`；实现 `9f8c93d` | OK |
| md 依赖 | 无 markdown 库 | 已用内置解析实现 |

**实测（2026-12-09 21:11，bge-m3:latest）**

- `/api/embed` 可用；中文短 query p50 **87ms**（5 次：81/87/87/90/93），cold load 2.87s。
- 3 条短文本 batch 227ms；486 字长 chunk 单条 1416ms；4/8 条长 chunk batch ≈965/998ms per chunk。
- 结论：query embedding 满足 150ms 检索预算；ingest 约 1 chunk/s，1-2k chunk 约 17-35 分钟，必须异步 + 进度。
- 注意：Ollama 默认 `keep_alive=5m`，空闲后首查会重新加载（本机冷启动 ~2.9s）；运行时设 `OLLAMA_KEEP_ALIVE=30m`，或应用启动时 warmup，避免首问超预算。

**结论**：真实 BGE-M3 已就绪；md 摄取 → L0-L5 已实现（`9f8c93d`），DB 已迁移到 WAL + `schema_version=1`。检索已按 `add-knowledge-retrieval` 切到 SQLite（fixtures 移除）；剩余是真实 40 章材料的 5/5/5 校准、PDF/txt/html 与热点。

### 13.2 开放问题（评审时拍板）

1. PDF 解析器选型：Day-0 后定，不锁版本。
2. 热点来源清单：先接哪些官方源/arXiv/GitHub？
3. 热点注入是否默认自动（T1）还是全部人工确认？
4. TTL 90 天、新鲜度半衰期 30 天是否接受？
5. 表格纯文本抽取的降级标准：什么情况标 `TABLE_DEGRADED`？
6. 节合并/重命名与重导入冲突：`force` 覆盖是否足够？
7. 多章 PDF 明确不支持，是否接受？
8. 是否需要在 v1 支持"热点摘要卡"（LLM 生成 3-5 条要点）还是只存原文 chunk？

## 14. 调研参考（2026-12）

- Anthropic, *Contextual Retrieval*（2024-09）：上下文增强 + Contextual BM25 + rerank 的失败率数据。https://www.anthropic.com/news/contextual-retrieval
- Zhou et al., *Beyond Chunk-Then-Embed: A Comprehensive Taxonomy and Evaluation of Document Chunking Strategies for Information Retrieval*（SIGIR 2026, arXiv:2602.16974）：切块方法任务相关；结构切分不输 LLM 切块；晚切块收益不一致。https://arxiv.org/abs/2602.16974
- Docling（IBM/开源）：布局感知文档解析、阅读顺序、表格/公式/代码、Markdown/JSON 输出。https://github.com/docling-project/docling
- BAAI, *BGE-M3*（arXiv:2402.03216）：1024 维、多语言、dense/sparse/ColBERT 多模式。https://arxiv.org/abs/2402.03216
- DocInsights 2026：RRF 融合与 rerank 的跨数据集实证；rerank 是最稳定的增益。https://aclanthology.org/2026.docinsights-1.pdf
- DocuSearch（arXiv:2609.01617）：parent-child + dense/BM25/KG + RRF + cross-encoder rerank 的生产案例。https://export.arxiv.org/abs/2609.01617
- DynaTree（arXiv:2605.31377）：时间敏感新闻检索；离线构建可复用检索树、在线轻量选择，避免查询时 agentic 检索。https://arxiv.org/abs/2605.31377
- 华为云：父子块 + 混合检索 + RRF(k=60) + rerank 的中文实践。https://bbs.huaweicloud.com/blogs/516945
- 中文 RAG 切块实践（天翼云/腾讯云/阿里云/华为 openGauss 等 2026 资料）：500-800 token、10-20% overlap、中文标点分隔、标题注入、最小块限制。

> 说明：具体参数是**起点**，不是结论；v1 用本语料的金标集做 A/B，再锁定 `chunker_version`。
