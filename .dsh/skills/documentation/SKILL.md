---
name: documentation
description: 编写、更新或修改项目文档与规范时使用；提供文档规范索引。
whenToUse: 当用户明确要求更新文档、修改规范或编写新文档时。
---

# Documentation

本 skill 只作为**规范索引**，不包含规范正文。开始文档工作前，必须读取下列文档中的具体规范。

> 以下路径均从项目根目录开始解析，例如 `docs/standards/documentation.md` 指项目根目录下的 `docs/standards/documentation.md`。

## 必读

- `docs/standards/documentation.md`：文档编写规范。
- `docs/README.md`：文档中心与统一格式说明。

## 按需读取

- `docs/templates/standard.md`：新建文档时使用的模板。
- `docs/standards/development/*.md`：当文档变更涉及开发流程阶段要求时。
- `development` skill：当需要查看开发流程总览与阶段流转规则时。

## 执行前检查

- 确认用户确实要求更新文档。
- 新增或修改文档后，同步更新 `docs/README.md` 索引。
- 如果修改了规范正文，同步更新对应 skill 的 `SKILL.md` 索引。
