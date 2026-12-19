/**
 * 桌面窗口的可信页面判断与目录选择结果校验。
 * 主进程 IPC 只接受主窗口主框架且页面来源可信的请求：开发态只信任 devPageUrl 同源，
 * 打包态只信任加载的本地页面文件；目录选择结果只接受绝对路径。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isTrustedDevOrigin } from './server-host';

/** 判断页面来源所需的配置。 */
export interface TrustedPageOptions {
  /** 是否处于打包态。 */
  packaged: boolean;
  /** 开发页面来源，localhost 已归一为 127.0.0.1。 */
  devPageUrl: string;
  /** 打包态加载的本地页面文件绝对路径。 */
  packagedPagePath: string;
}

/** 判断页面 URL 是否属于当前窗口加载的可信页面。 */
export function isTrustedPageUrl(pageUrl: string, options: TrustedPageOptions): boolean {
  if (!options.packaged) {
    return isTrustedDevOrigin(pageUrl, options.devPageUrl);
  }
  try {
    const page = new URL(pageUrl);
    if (page.protocol !== 'file:' || page.username !== '' || page.password !== '') return false;
    const expected = pathToFileURL(path.resolve(options.packagedPagePath));
    return page.hostname === expected.hostname && page.pathname === expected.pathname;
  } catch {
    return false;
  }
}

/** 从系统目录选择框结果中取第一个绝对路径；取消或结果不可用时返回 null。 */
export function pickSelectedDirectory(
  canceled: boolean,
  filePaths: readonly string[] | undefined,
): string | null {
  if (canceled || !Array.isArray(filePaths) || filePaths.length === 0) return null;
  const selected = filePaths[0];
  if (typeof selected !== 'string') return null;
  const trimmed = selected.trim();
  if (trimmed === '' || !path.isAbsolute(trimmed)) return null;
  return trimmed;
}
