# TagHaven 代理指南

TagHaven 是面向个人使用的本地文件标签管理原型：以项目目录保存原件、JSON 元数据和可重建的 SQLite 检索索引，提供标签、检索、预览和文件维护。项目仍在原型开发阶段，功能、界面与数据格式可能变化；不要将其描述为成熟稳定的正式产品，也不要把应用定位限定为 Windows。当前发行组装和部分桌面能力可能特定于平台，应按代码与验证结果分别说明。

## 技术栈

- pnpm workspace（根 `package.json` 的 `packageManager` 声明 `pnpm@11.7.0`）+ Node.js 22 及以上 + TypeScript 5.8；全仓库 ESM，仅 `apps/desktop` 用 CommonJS
- 后端：Fastify 5 + Prisma 6 + SQLite（`apps/server`，端口 3000）
- 前端：Vue 3 + Vite 6 + Element Plus（`apps/web`，开发端口 5173）
- 桌面：Electron 34 + electron-builder（`apps/desktop`）
- 共享包：`@tag-haven/shared`（`packages/shared`）

## 仓库结构

| 路径 | 角色 |
|---|---|
| `apps/server/` | API 服务；Prisma 模型在 `prisma/`，环境变量在 `.env` |
| `apps/web/` | 前端单页应用 |
| `apps/desktop/` | Electron 主进程与 preload |
| `packages/shared/` | 前后端共享的类型与常量，编译到 `dist` |
| `docs/` | 全部文档 |
| `scripts/check-docs.mjs` | 文档结构校验 |
| `.dsh/skills/` | `coding` 和 `writing-docs` 分别索引编码与文档规范 |

## 常用命令

以下命令都在仓库根目录执行。

| 命令 | 作用 |
|---|---|
| `pnpm install` | 安装全部 workspace 的依赖 |
| `pnpm dev` | 同时启动共享包、后端、前端 |
| `pnpm dev:server` / `pnpm dev:web` / `pnpm dev:desktop` | 单独启动后端、前端、桌面壳 |
| `pnpm build` | 构建四个 workspace |
| `pnpm typecheck` | 四个 workspace 的类型检查 |
| `pnpm prisma:generate` | 生成 Prisma Client |
| `pnpm --filter @tag-haven/server prisma:push` | 把表结构同步到 SQLite |
| `pnpm --filter @tag-haven/server start` | 以生产模式启动后端 |
| `pnpm docs:check` | 校验文档索引、链接、标题、长度与 Git 跟踪 |

## 硬性约定

1. **代码完成必须同步文档**：代码实现、修复、重构或配置调整完成后，主动检查并更新 `docs/` 中受影响的文档。代码是事实来源，代码与文档不一致时以代码为准修正文档，不保留描述旧行为的段落；确实没有受影响文档时，在交付说明写明核对结论。`AGENTS.md` 与 `.dsh/skills/` 只在用户明确要求时修改。
2. **文档可独立更新**：用户明确要求文档任务时，可以不伴随代码改动单独更新文档；这类任务只改文档，发现代码问题只报告。
3. **先读规范再动手**：编写或审查代码前读 `docs/规范/` 下的代码约定和代码规范。涉及数据库访问、表结构、Prisma 模型或迁移时加读数据库规范。动文档前读文档规范。
4. **不设开发阶段流程**：任务直接推进；需要用户拍板的事项集中到回复末尾一次性提出。新增依赖、改表结构、删文件、改公开接口契约、改安全相关逻辑，先问用户。
5. **新文件纳入 Git**：新建的项目文件主动执行 `git add <路径>`（被 `.gitignore` 忽略的除外）；不提交，除非用户要求。
6. **临时文件放 `./.temp/`**：调试脚本、临时输出、过程笔记都放这里；该目录随时可能被清理，不放需要长期保留的内容，也不纳入 Git。
7. **不入库的内容**：`apps/server/.env`、`apps/server/prisma/*.db`、各 `dist/`、`release/`、`.temp/`。文档与日志中不出现真实密码或密钥。
8. **语言**：界面文案、错误提示与代码注释用中文；标识符、字段名、路径用英文。
9. **如实报告**：没有实际运行过的命令，不得描述为已验证。开发与验证结束后停止本次启动的实例，释放端口。
10. **文档校验**：新增、移动或重命名的文档必须 `git add`；每次文档编辑后执行 `pnpm docs:check`，不通过就修到通过。

## 文档

全部文档的唯一入口：[文档索引](docs/索引.md)。索引按模块分组直接列出全部正文，找任何实现细节都从这里开始。

接口协议（路径、请求体、响应字段与错误文案）不写进文档，以 `apps/server/src/` 的代码为准；文档只写结构、流程与行为规则。
