# Glossary

| 术语 | 定义 |
|---|---|
| collection | 用户可见的“章/文件夹”，一个 collection 可以包含多个文档。 |
| 文档角色 | 文档的用途分类：`course` 课程、`reference` 参考、`artifact` 工件；工件不参与检索。 |
| 软删除 | 使用 `deleted_at` 隐藏文档但保留原始数据和版本，可恢复。 |
| 校准 | 用真实标注问题确定 coverage 阈值并写入 `calibrations`；不等于“模型自认为准确”。 |
| 知识问题 | 用户要求解释、说明、比较、给步骤或给依据的问题；与命令、计划、测验等非知识意图区分。 |
| 检索通路 | 一次知识回答的完整路径：问题判定 → 检索 → 覆盖率判定 → 回答组织 → 引用校验 → 展示。它不等于单独的向量检索。 |
| 混合检索 | 同时用语义向量和关键词两路召回候选。 |
| 融合排序 | 把多路召回的排名合成为一个排序；当前使用 RRF。 |
| 重排 | 对融合后的少量候选用 cross-encoder 重新打分；当前用本地 BGE reranker，top 8。 |
| 父子索引 | 层级索引：section 是父块，chunk 是子块；检索召回 child，再展开 parent section。 |
| child-first | 先检索 chunk，再展开它所属的 section 作为上下文。 |
| section 展开 | 用命中的 chunk 找到父级 section，给回答提供完整上下文。 |
| coverage | 材料对当前问题的覆盖判定：full、partial、zero。 |
| partial | 材料只覆盖问题的一部分；回答已覆盖部分，并明确其余部分没有展开。 |
| 返回条数 | 经 section 聚合后实际返回的 hits 数，不等于请求的 `top_k`。 |
| 引用 | 来自本轮实际命中的材料片段；quote 必须是原文子串。 |
