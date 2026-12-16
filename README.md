# TagHaven

高度定制化的文件标签管理工具（个人项目）。

当前状态：**可运行的空程序骨架**。后端、前端与共享包已能跑通，桌面壳只做了类型检查与构建、没有实际运行；项目、标签、检索、预览、浏览器插件等业务功能都还没有实现。已实现的范围与差距见 [系统架构](docs/系统架构.md)。

## 技术栈

- Monorepo：pnpm workspace（`packageManager` 声明 `pnpm@11.7.0`），Node.js 22 及以上
- 后端：Node.js + TypeScript + Fastify 5 + Prisma 6（SQLite）
- 前端：Vue 3 + Vite 6 + Element Plus
- 桌面：Electron 34 + electron-builder
- 共享包：`@tag-haven/shared`

## 目录结构

```text
apps/
  server/    # Fastify API + Prisma
  web/       # Vue 3 前端
  desktop/   # Electron 桌面壳
packages/
  shared/    # 前后端共享类型与常量
docs/        # 全部文档，入口是 docs/索引.md
scripts/     # 文档结构校验
```

## 常用命令

都在仓库根目录执行。

```bash
# 安装全部依赖
pnpm install

# 启动开发服务（共享包 + 后端 + 前端；Electron 需单独启动）
pnpm dev

# 分别启动
pnpm dev:server
pnpm dev:web
pnpm dev:desktop

# 构建与类型检查
pnpm build
pnpm typecheck

# 生成 Prisma Client、同步 SQLite 表结构
pnpm prisma:generate
pnpm --filter @tag-haven/server prisma:push

# 校验文档
pnpm docs:check
```

## 本地地址

- 后端健康检查：<http://127.0.0.1:3000/api/health>
- 前端开发地址：<http://127.0.0.1:5173/>
- 桌面模式：先启动 `pnpm dev:web`，再运行 `pnpm dev:desktop`（这条链路没有实际运行验证）

## 接手先读

1. [文档索引](docs/索引.md)：全部文档的入口。
2. [项目定位](docs/业务/项目定位.md) 与 [功能范围](docs/业务/功能范围.md)：要做什么、不做什么。
3. [系统架构](docs/系统架构.md)：现在有什么、缺什么。
4. [规范索引](docs/规范/索引.md)：写代码、建表、写文档前必读。
5. [本地开发](docs/运维/本地开发.md)：把项目跑起来。
