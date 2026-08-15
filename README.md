# TagHaven

高度定制化文件标签管理工具（个人项目）。

当前状态：**可运行的空程序骨架**，已按《最初构思.md》完成基础环境初始化。

## 技术栈

- Monorepo：pnpm workspace
- 后端：Node.js + TypeScript + Fastify + Prisma (SQLite)
- 前端：Vue 3 + Vite + Element Plus
- 桌面：Electron
- 共享包：`@tag-haven/shared`

## 目录结构

```text
apps/
  server/    # Fastify API + Prisma
  web/       # Vue 3 前端
  desktop/   # Electron 桌面壳
packages/
  shared/    # 前后端共享类型与常量
```

## 常用命令

```bash
# 安装全部依赖
pnpm install

# 启动全部开发服务（后端 + 前端 + 共享包监听；Electron 需单独启动）
pnpm dev

# 分别启动
pnpm dev:server
pnpm dev:web
pnpm dev:desktop

# 构建
pnpm build

# 类型检查
pnpm typecheck

# 初始化/更新 SQLite 数据库结构
pnpm --filter @tag-haven/server prisma:push
```

## 验证

- 后端健康检查：<http://127.0.0.1:3000/api/health>
- 前端开发地址：<http://127.0.0.1:5173/>
- 桌面模式：先启动 `pnpm dev:web`，再运行 `pnpm dev:desktop`
