/**
 * 桌面开发态本地后端托管：以 Electron 内置 Node 或系统 Node 启动已构建的后端入口，
 * 等待进程间就绪消息后记录 `127.0.0.1:随机端口`；失败或退出时回收子进程与状态。
 * 只用于未打包的开发态，不读取也不经 IPC 传递项目访问密钥。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

/** 后端监听主机与页面来源统一使用的回环字面量 */
export const SERVER_HOST = '127.0.0.1';

/** 后端就绪消息类型；与 apps/server/src/index.ts 中的约定一致 */
const READY_MESSAGE_TYPE = 'server-ready';

/** 请求后端优雅退出的 IPC 消息类型 */
const SHUTDOWN_MESSAGE_TYPE = 'shutdown';

/** 启动就绪默认超时（毫秒） */
const DEFAULT_READY_TIMEOUT_MS = 20_000;

/** 强制结束前等待优雅退出的宽限时间（毫秒） */
const STOP_GRACE_MS = 3_000;

/** 页面开发服务器默认地址 */
const DEFAULT_DEV_SERVER_URL = `http://${SERVER_HOST}:5173`;

/** 解析出的本机后端地址 */
export interface ServerAddress {
  /** 固定回环主机 */
  host: string;
  /** 后端实际监听端口 */
  port: number;
  /** 完整基址，形如 `http://127.0.0.1:端口` */
  origin: string;
}

/** 启动本地后端所需的路径与环境 */
export interface ServerLauncherOptions {
  /** 后端入口文件绝对路径（已构建的 js 文件） */
  entryPath: string;
  /** 后端工作目录，用于定位 `.env` 与 Prisma */
  serverDir: string;
  /** 启动后端使用的 Node 兼容可执行文件路径 */
  nodePath: string;
  /** 传递给后端的额外环境变量 */
  env?: NodeJS.ProcessEnv;
  /** 就绪超时（毫秒），默认 20 秒 */
  readyTimeoutMs?: number;
  /** 把子进程输出转给日志 */
  onLog?: (source: 'stdout' | 'stderr', text: string) => void;
}

/** 本地后端句柄 */
export interface ManagedServer {
  /** 就绪后的地址；尚未就绪或已退出时为 null */
  getAddress(): ServerAddress | null;
  /** 等待后端就绪；失败、提前退出或超时时 reject */
  waitUntilReady(): Promise<ServerAddress>;
  /** 请求优雅退出并等待回收；失败时强制结束 */
  stop(): Promise<void>;
  /** 进程是否仍在运行 */
  isRunning(): boolean;
}

/** 开发态后端的现有可执行路径：优先工作区内 Electron 的 Node 模式，其次系统 Node */
function resolveNodeExecutable(desktopDir: string): string {
  const electronBinary =
    process.platform === 'win32'
      ? path.join(desktopDir, 'node_modules', 'electron', 'dist', 'electron.exe')
      : path.join(desktopDir, 'node_modules', 'electron', 'dist', 'electron');
  if (existsSync(electronBinary)) return electronBinary;
  return process.execPath;
}

/** 是否为使用 Electron 内置 Node 模式的可执行文件 */
function usesElectronNodeMode(nodePath: string): boolean {
  return /electron(\.exe)?$/i.test(nodePath);
}

/**
 * 构造后端子进程环境：固定桌面随机端口形态。
 * 项目配置（TAGHAVEN_PROJECT_ROOT、TAGHAVEN_PROJECT_TOKEN）只由后端从环境变量读取，
 * 经父进程环境继承给子进程，不进入渲染进程与 IPC。
 */
function buildServerEnv(nodePath: string, extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  env.APP_MODE = 'electron';
  env.PORT = '0';
  env.HOST = SERVER_HOST;
  if (usesElectronNodeMode(nodePath)) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  return env;
}

/** 校验就绪消息中的端口 */
function parseReadyPort(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < 1 || value > 65535) return null;
  return value;
}

/**
 * 启动本地后端并返回句柄。就绪前地址为 null；子进程异常退出或超时会回收并 reject。
 * `nodePath` 指向 Electron 时会自动设置 `ELECTRON_RUN_AS_NODE=1`。
 */
export function startLocalServer(options: ServerLauncherOptions): ManagedServer {
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  let address: ServerAddress | null = null;
  let stopped = false;
  let settled = false;
  let readyResolve: ((value: ServerAddress) => void) | null = null;
  let readyReject: ((reason: Error) => void) | null = null;

  const env = buildServerEnv(options.nodePath, options.env);
  const child: ChildProcess = spawn(options.nodePath, [options.entryPath], {
    cwd: options.serverDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });

  const readyPromise = new Promise<ServerAddress>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  /** 子进程结束的等待句柄；重复停止时据此等待，避免遗留占用工作目录或端口的进程 */
  const childExited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });

  // 超时或失败时必须结束子进程，避免遗留占用端口的后端进程。
  const fail = (message: string): void => {
    if (settled) return;
    settled = true;
    address = null;
    stopped = true;
    if (child.exitCode === null && !child.killed) {
      child.kill();
    }
    readyReject?.(new Error(message));
  };

  const timeout = setTimeout(() => {
    fail(`本地后端启动超时（${readyTimeoutMs} 毫秒）`);
  }, readyTimeoutMs);

  child.stdout?.on('data', (chunk: Buffer | string) => {
    options.onLog?.('stdout', String(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    options.onLog?.('stderr', String(chunk));
  });

  child.on('message', (message: unknown) => {
    if (message === null || typeof message !== 'object') return;
    const record = message as { type?: unknown; host?: unknown; port?: unknown };
    if (record.type !== READY_MESSAGE_TYPE) return;
    const port = parseReadyPort(record.port);
    if (port === null || record.host !== SERVER_HOST) {
      fail('本地后端返回的就绪地址无效');
      return;
    }
    if (settled) return;
    clearTimeout(timeout);
    settled = true;
    address = { host: SERVER_HOST, port, origin: `http://${SERVER_HOST}:${port}` };
    readyResolve?.(address);
  });

  child.on('error', (error) => {
    clearTimeout(timeout);
    fail(`无法启动本地后端：${error.message}`);
  });

  child.on('exit', (code, signal) => {
    clearTimeout(timeout);
    address = null;
    if (!settled) {
      fail(`本地后端启动失败（退出码 ${code ?? 'null'}，信号 ${signal ?? 'null'}）`);
    }
  });

  const stop = async (): Promise<void> => {
    if (stopped) {
      // 超时或失败已经触发回收：继续等待子进程真正退出，保证调用方可以立即清理工作目录。
      await childExited;
      return;
    }
    stopped = true;
    address = null;
    if (child.exitCode !== null || child.signalCode !== null) {
      await childExited;
      return;
    }
    await new Promise<void>((resolve) => {
      const forceTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, STOP_GRACE_MS);
      void childExited.then(() => {
        clearTimeout(forceTimer);
        resolve();
      });
      if (child.connected) {
        try {
          child.send({ type: SHUTDOWN_MESSAGE_TYPE });
        } catch {
          child.kill();
        }
      } else {
        child.kill();
      }
    });
    await childExited;
  };

  return {
    getAddress: () => address,
    waitUntilReady: () => readyPromise,
    stop,
    isRunning: () => child.exitCode === null && !stopped,
  };
}

/**
 * 从 desktop 目录解析仓库内已构建的后端入口与工作目录。
 * 目录层级：`apps/desktop` → `apps` → 仓库根。
 */
export function resolveServerPaths(desktopDir: string): {
  serverDir: string;
  serverEntry: string;
} {
  const appsDir = path.dirname(desktopDir);
  const serverDir = path.join(appsDir, 'server');
  return { serverDir, serverEntry: path.join(serverDir, 'dist', 'index.js') };
}

/** 创建开发态本地后端启动器，自动定位仓库内的后端构建产物 */
export function createDesktopServerLauncher(
  desktopDir: string,
  options?: Pick<ServerLauncherOptions, 'env' | 'readyTimeoutMs' | 'onLog'>,
): ManagedServer {
  const { serverDir, serverEntry } = resolveServerPaths(desktopDir);
  if (!existsSync(serverEntry)) {
    throw new Error(
      `未找到已构建的后端入口：${serverEntry}。请先构建 @tag-haven/server 后再启动桌面开发态。`,
    );
  }
  return startLocalServer({
    entryPath: serverEntry,
    serverDir,
    nodePath: resolveNodeExecutable(desktopDir),
    ...options,
  });
}

/** 把页面开发服务器地址中的 localhost 归一为 127.0.0.1，保证 Origin 一致 */
export function normalizeDevServerUrl(raw: string | undefined): string {
  if (!raw || raw.trim() === '') return DEFAULT_DEV_SERVER_URL;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return DEFAULT_DEV_SERVER_URL;
    if (parsed.hostname.toLowerCase() === 'localhost') {
      parsed.hostname = SERVER_HOST;
    }
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return DEFAULT_DEV_SERVER_URL;
  }
}

/** 判断页面 URL 是否属于可信的本机开发页面来源：主机、协议与端口必须完全一致 */
export function isTrustedDevOrigin(pageUrl: string, devServerUrl: string): boolean {
  try {
    const page = new URL(pageUrl);
    const trusted = new URL(devServerUrl);
    const pageHost = page.hostname.toLowerCase();
    if (pageHost !== SERVER_HOST && pageHost !== 'localhost') return false;
    return page.origin === trusted.origin;
  } catch {
    return false;
  }
}

/** 供测试使用的路径解析函数集合 */
export const serverHostTesting = {
  resolveNodeExecutable,
  usesElectronNodeMode,
  buildServerEnv,
};
