---
name: database-management
description: "TagHaven 数据库规范索引：表与字段注释、禁止物理外键、索引、必备字段、时间口径与变更流程。正文在 docs/规范/数据库规范.md。"
whenToUse: 设计或修改表结构、编写 Prisma 模型、执行迁移或手写 SQL 时。
---

# 数据库规范索引

本 skill 只是索引，规范正文在 `docs/规范/数据库规范.md`。改表结构前先读正文，并先问用户。

## 必读

- `docs/规范/数据库规范.md`：数据库规范正文，含 Prisma 6 与 SQLite 的实际行为。
- `apps/server/prisma/schema.prisma`：当前的数据模型。

## 配套规范

- `docs/规范/代码约定.md`：数据库访问入口与禁止手写 SQL 的约定。
- `docs/业务/数据组织.md`：项目、空间、文件、标签的业务概念。
