---
name: writing-docs
description: "TagHaven 文档编写规范索引：结构、命名、骨架、长度上限、写作要求、校验与版本控制。正文在 docs/规范/文档规范.md。"
whenToUse: 用户明确要求更新或维护文档时；代码任务完成后同步受影响文档时；需要新增文档、拆分过长文档、修复索引或链接时。
---

# 文档编写规范索引

本 skill 只是索引，规范正文在 `docs/规范/文档规范.md`。新增、修改、拆分或删除 `docs/` 与 `AGENTS.md` 下任何文件前，先读正文。

## 必读

- `docs/规范/文档规范.md`：文档编写规范正文。
- `docs/索引.md`：全部文档的唯一入口，用来定位受影响的文档。

## 随附资源

| 路径 | 用途 |
|---|---|
| `assets/templates/模块概览.md` | 模块或功能概览模板 |
| `assets/templates/契约参考.md` | 字段、数据结构与表结构模板 |
| `assets/templates/操作步骤.md` | 操作步骤模板 |
| `references/提交前清单.md` | 每次文档编辑结束前逐项核对 |

## 执行顺序

1. 读 `docs/规范/文档规范.md`。
2. 读相关代码确认现状，再改文档。
3. 写文件 → `git add <路径>` → 在仓库根目录执行 `pnpm docs:check`。
4. 对照 `references/提交前清单.md`。
