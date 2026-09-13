---
title: 文档编写规范
status: active
updated: 2026-08-16
owner: tag-haven
---

# 文档编写规范

## 背景与目的

统一项目文档的组织方式、格式与更新规则，避免文档分散和格式不一致。

## 适用范围

所有项目文档，包括规范、说明、模板和索引。

## 规范正文

### 1. 存放位置

- 所有项目文档统一放在 `./docs` 下。
- 禁止在项目根目录或其他位置散落正式文档。
- 临时文档（如草稿、临时说明）放在 `./.temp` 下，不放入 `./docs`；`./.temp` 随时可能被用户清理。

### 2. 目录组织

- `docs/README.md`：文档中心与索引。
- `docs/templates/`：文档模板。
- `docs/standards/`：开发与协作规范正文。
- 后续如需要，可增加 `docs/guides/`、`docs/decisions/` 等目录。

### 3. 统一格式

- 所有文档使用 Markdown。
- 文档开头必须包含 YAML frontmatter：

  ```markdown
  ---
  title: 文档标题
  status: draft | active | deprecated
  updated: YYYY-MM-DD
  owner: tag-haven
  ---
  ```

- 新文档必须参考 `docs/templates/standard.md`。
- 文档命名使用 kebab-case，例如 `development-process.md`。

### 4. 更新触发条件

- 只有用户明确要求“更新文档 / 修改规范 / 写文档”时，才允许更新文档。
- 新增或修改文档后，必须同步更新 `docs/README.md` 索引。
- 修改规范正文后，如果对应 skill 的总览或索引发生变化，必须同步更新 skill。

### 5. Skill 与文档的关系

- `development` skill 承载开发流程总览，并索引各开发阶段文件。
- 各开发阶段的具体要求分散在 `docs/standards/development/` 下的独立文件中。
- 其他 skill 仍作为规范索引，具体内容以 `docs/` 下的正文为准。
- AI 应通过 skill 判断需要读取哪些文档，再读取对应正文。
