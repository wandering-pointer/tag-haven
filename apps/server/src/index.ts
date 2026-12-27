/**
 * TagHaven 后端启动入口：读取环境变量、创建 Prisma Client 与应用、监听端口并优雅退出。
 * 环境变量只在入口读取；应用组装与边界规则位于 app.ts 与 middleware/。
 */
import { CaptureStore } from './repositories/capture-settings.js';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { resolveServerLocale } from './lib/locale-config.js';
import { registerProjectRoutes, type DesktopFileResolver } from './routes/project.js';
import { DEFAULT_TRUSTED_ORIGINS } from './middleware/local-boundary.js';

/** 环境变量文本：缺省为空字符串，由创建应用时判定是否有效 */
function readEnv(name: string): string | null {
  const value = process.env[name];
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * 读取可信页面来源列表：逗号分隔的完整 origin。
 * 显式配置时只信任列出的回环来源；Electron 模式未配置时不信任任何跨域来源，
 * 由启动器把实际页面来源传入；普通服务模式未配置时默认信任 Vite 开发页面来源。
 */
function readTrustedOrigins(): readonly string[] {
  const raw = readEnv('TAGHAVEN_TRUSTED_ORIGINS');
  if (raw !== null) return raw.split(',');
  if (process.env.APP_MODE === 'electron') return [];
  return DEFAULT_TRUSTED_ORIGINS;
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

/** 全局只保存历史入口；独立版显式指定用户配置位置。 */
const globalDirectory = readEnv('TAGHAVEN_CONFIG_DIR') ?? path.join(
  readEnv('APPDATA') ?? readEnv('XDG_CONFIG_HOME') ?? path.join(os.homedir(), '.config'),
  'TagHaven', 'config',
);

/**
 * 界面语言配置：优先环境变量；普通服务模式再读取执行目录的 locale.json。
 * 资源根目录按入口位置推算：开发态为仓库根，便携版为成品根目录。
 */
const localeConfig = resolveServerLocale({
  env: process.env,
  cwd: process.cwd(),
  resourceRoot: fileURLToPath(new URL('../../../', import.meta.url)),
  appMode: process.env.APP_MODE,
});

/** 只绑定托管子进程与主进程之间的私有消息，不接受页面路径。 */
let resolveDesktopFile: DesktopFileResolver | undefined;
/** 仅桌面自动分配端口时尝试复用，显式端口配置始终优先。 */
const port = readPort();
const desktop = process.env.APP_MODE === 'electron' && port === 0;
const { app, projectReady } = await createApp({
  globalDirectory,
  desktop,
  projectRoot: readEnv('TAGHAVEN_PROJECT_ROOT'),
  trustedOrigins: readTrustedOrigins(),
  locale: localeConfig.locale,
  registerProjectRoutes: (instance, deps) => registerProjectRoutes(instance, {
    ...deps,
    bindDesktopResolver(resolve) { resolveDesktopFile = resolve; },
  }),
});

/** 读取失败、未启用常驻或端口不可用时，保留原有随机端口行为。 */
async function listen(): Promise<void> {
  if (desktop) {
    const config = await new CaptureStore(globalDirectory).read().catch(() => null);
    const preferred = config?.desktopPort;
    if (config?.enabled && config.residents.length && preferred &&
        Number.isInteger(preferred) && preferred > 0 && preferred <= 65535) {
      try {
        await app.listen({ port: preferred, host: LISTEN_HOST });
        return;
      } catch {
        app.log.warn('常驻插件端口不可用，改用随机端口');
      }
    }
  }
  await app.listen({ port, host: LISTEN_HOST });
}

/** 是否已有一次退出流程在执行，避免多个信号或消息重复关闭 */
let shutdownStarted = false;

/** 一次优雅退出流程：先停止接单，再断开数据库 */
const shutdownOnce = async (reason: string): Promise<void> => {
  if (shutdownStarted) return;
  shutdownStarted = true;
  app.log.info({ reason }, '收到退出信号，开始关闭服务');
  try {
    await app.close();
  } finally {
    process.exit(0);
  }
};

// 只有通过带 IPC 的子进程启动时才发送就绪/退出消息；独立运行时不受影响。
const ipcChannelAvailable = typeof process.send === 'function';
if (ipcChannelAvailable) {
  process.on('message', (message: unknown) => {
    if (process.env.APP_MODE === 'electron' && !shutdownStarted && resolveDesktopFile &&
        message && typeof message === 'object' && 'type' in message && message.type === 'desktop-file') {
      const { requestId, fileId } = message as Record<string, unknown>;
      if (typeof requestId !== 'string' || typeof fileId !== 'string') return;
      const reply = { type: 'desktop-file-result', requestId, fileId };
      void resolveDesktopFile(fileId).catch(() => null).then((resolved) => {
        if (!shutdownStarted && process.connected) {
          process.send?.({ ...reply, ...resolved }, (error: Error | null) => {
            if (error && !shutdownStarted) app.log.warn('桌面原件请求的接收端已断开');
          });
        }
      });
      return;
    }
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
  await listen();
  const address = app.server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  app.log.info({ host: LISTEN_HOST, port: actualPort, projectReady }, 'TagHaven 后端已启动');
  if (ipcChannelAvailable) {
    process.send?.({ type: READY_MESSAGE_TYPE, host: LISTEN_HOST, port: actualPort });
  }
} catch (error) {
  app.log.error({ err: error }, 'TagHaven 后端启动失败');
  await app.close();
  process.exit(1);
}

process.on('SIGINT', () => {
  void shutdownOnce('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdownOnce('SIGTERM');
});
