/**
 * 用操作系统默认程序打开项目原件。
 * 只接收调用方已核验过的绝对路径，按平台选择系统打开程序并以参数数组启动，不经过 shell，
 * 避免路径中的特殊字符被当成命令解释。启动失败时抛出错误，由业务层转换为中文提示。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

/** 启动外部程序所需的最小进程接口，便于测试注入。 */
export interface SystemOpenChild {
  /** 监听进程事件。 */
  once(event: string, listener: (...args: any[]) => void): unknown;
  /** 解除父进程对子进程的引用，使服务退出不被外部程序拖住。 */
  unref(): void;
}

/** 打开外部程序的可选配置；测试可替换平台与启动函数。 */
export interface SystemOpenOptions {
  /** 目标平台；缺省取当前运行平台。 */
  platform?: NodeJS.Platform;
  /** 启动外部程序的实现；缺省使用 child_process.spawn。 */
  spawnProcess?: (command: string, args: readonly string[]) => SystemOpenChild;
}

/** 一次系统打开调用的命令与参数。 */
export interface SystemOpenCommand {
  /** 系统打开程序。 */
  command: string;
  /** 传给打开程序的参数，只包含已核验的绝对路径。 */
  args: string[];
}

/**
 * 按平台选择打开原件的命令：Windows 用 explorer.exe 调起文件关联，
 * macOS 用 open，其余平台用 xdg-open。路径必须是绝对路径。
 */
export function systemOpenCommandFor(
  absolutePath: string,
  platform: NodeJS.Platform = process.platform,
): SystemOpenCommand {
  if (typeof absolutePath !== 'string' || !path.isAbsolute(absolutePath)) {
    throw new Error('只能打开绝对路径');
  }
  if (platform === 'win32') {
    return { command: 'explorer.exe', args: [absolutePath] };
  }
  if (platform === 'darwin') {
    return { command: 'open', args: [absolutePath] };
  }
  return { command: 'xdg-open', args: [absolutePath] };
}

/**
 * 用系统默认程序打开一个绝对路径的原件。
 * 外部程序启动成功后立即解除引用；启动失败、找不到打开程序或参数非法时 reject。
 */
export async function openWithSystemDefault(
  absolutePath: string,
  options: SystemOpenOptions = {},
): Promise<void> {
  const command = systemOpenCommandFor(absolutePath, options.platform ?? process.platform);
  const spawnProcess =
    options.spawnProcess ??
    ((cmd: string, args: readonly string[]): SystemOpenChild =>
      spawn(cmd, [...args], { detached: true, stdio: 'ignore', windowsHide: true }));
  await new Promise<void>((resolve, reject) => {
    let child: SystemOpenChild;
    try {
      child = spawnProcess(command.command, command.args);
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    let settled = false;
    child.once('spawn', () => {
      if (settled) {
        return;
      }
      settled = true;
      child.unref();
      resolve();
    });
    child.once('error', (error: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}
