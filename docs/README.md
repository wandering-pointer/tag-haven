# TagHaven 文档中心

本文档目录是项目规范与项目文档的**唯一事实来源**。所有文档统一放在 `./docs` 下。

> 默认不修改本文档目录；只有用户明确要求“更新文档 / 修改规范 / 写文档”时才允许变更。

## 文档索引

| 路径 | 说明 | 状态 |
| --- | --- | --- |
| `docs/README.md` | 本文档中心与统一格式说明 | active |
| `docs/templates/standard.md` | 规范类文档统一模板 | active |
| `docs/standards/development/01-requirement-clarification.md` | S1 需求澄清阶段要求 | active |
| `docs/standards/development/02-design.md` | S2 方案设计阶段要求 | active |
| `docs/standards/development/03-implementation.md` | S3 编码实现阶段要求 | active |
| `docs/standards/development/04-testing.md` | S4 测试验证阶段要求 | active |
| `docs/standards/development/05-delivery.md` | S5 代码交付阶段要求 | active |
| `docs/standards/documentation.md` | 文档编写规范 | active |

> 开发流程总览与阶段流转规则由 `.dsh/skills/development/SKILL.md` 承载，不再作为 docs 文档维护。

## 统一格式

- 所有文档使用 Markdown，并在开头使用 YAML frontmatter：

  ```markdown
  ---
  title: 文档标题
  status: draft | active | deprecated
  updated: YYYY-MM-DD
  owner: tag-haven
  ---
  ```

- 新文档必须基于 `docs/templates/standard.md` 创建。
- 新增或修改文档后，必须同步更新本索引。

## 文档变更规则

- 只有用户明确要求时才允许更新文档。
- 修改开发规范时，必须同步更新：
  1. `docs/standards/development/*.md` 或相关规范正文；
  2. `docs/README.md` 索引；
  3. 对应 skill 的 `SKILL.md`（如果总览或索引发生变化）。
- `development` skill 承载开发流程总览并索引各阶段文件；各阶段的具体要求以 `docs/standards/development/*.md` 正文为准。
