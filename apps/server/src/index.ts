/**
 * TagHaven 后端启动入口：读取环境变量、创建 Prisma Client 与应用、监听端口并优雅退出。
 * 环境变量只在入口读取；应用组装与边界规则位于 app.ts 与 middleware/。
 */
import { PrismaClient } from '@prisma/client';
import { createApp } from './app.js';
import { registerProjectRoutes } from './routes/project.js';

/** 环境变量文本：缺省为空字符串，由创建应用时判定是否有效 */
function readEnv(name: string): string | null {
  const value = process.env[name];
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** 监听端口：未指定时按运行形态决定，桌面模式使用随机端口 */
function readPort(): number {
  const raw = process.env.PORT;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) return parsed;
  }
  return process.env.APP_MODE === 'electron' ? 0 : 3000;
}

/** 监听主机：固定回环地址，不提供对外网监听的配置 */
const LISTEN_HOST = '127.0.0.1';

/** 进程间消息：后端已监听并返回实际端口 */
const READY_MESSAGE_TYPE = 'server-ready';

/** 进程间消息：父进程请求后端优雅退出 */
const SHUTDOWN_MESSAGE_TYPE = 'shutdown';

/** 启动失败或退出时的清理：关闭应用并断开 Prisma */
async function shutdown(app: Awaited<ReturnType<typeof createApp>>['app'], prisma: PrismaClient): Promise<void> {
  await app.close();
  await prisma.$disconnect();
}

const prisma = new PrismaClient();

const { app, projectReady } = await createApp({
  prisma,
  projectRoot: readEnv('TAGHAVEN_PROJECT_ROOT'),
  projectToken: readEnv('TAGHAVEN_PROJECT_TOKEN'),
  registerProjectRoutes,
});

const port = readPort();

/** 是否已有一次退出流程在执行，避免多个信号或消息重复关闭 */
let shutdownStarted = false;

/** 一次优雅退出流程：先停止接单，再断开数据库 */
const shutdownOnce = async (reason: string): Promise<void> => {
  if (shutdownStarted) return;
  shutdownStarted = true;
  app.log.info({ reason }, '收到退出信号，开始关闭服务');
  try {
    await shutdown(app, prisma);
  } finally {
    process.exit(0);
  }
};

// 只有通过带 IPC 的子进程启动时才发送就绪/退出消息；独立运行时不受影响。
const ipcChannelAvailable = typeof process.send === 'function';
if (ipcChannelAvailable) {
  process.on('message', (message: unknown) => {
    if (
      message !== null &&
      typeof message === 'object' &&
      (message as { type?: unknown }).type === SHUTDOWN_MESSAGE_TYPE
    ) {
      void shutdownOnce('ipc-shutdown');
    }
  });
  process.on('disconnect', () => {
    // 父进程退出或连接断开时回收后端，避免留下孤儿进程占用端口。
    void shutdownOnce('ipc-disconnect');
  });
}

try {
  await app.listen({ port, host: LISTEN_HOST });
  const address = app.server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  app.log.info({ host: LISTEN_HOST, port: actualPort, projectReady }, 'TagHaven 后端已启动');
  if (ipcChannelAvailable) {
    process.send?.({ type: READY_MESSAGE_TYPE, host: LISTEN_HOST, port: actualPort });
  }
} catch (error) {
  app.log.error({ err: error }, 'TagHaven 后端启动失败');
  await prisma.$disconnect();
  process.exit(1);
}

process.on('SIGINT', () => {
  void shutdownOnce('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdownOnce('SIGTERM');
});
