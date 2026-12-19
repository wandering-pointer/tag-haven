/**
 * 执行目录语言配置读取：优先桌面桥接，其次本机后端接口。
 * 所有读取失败、空值、非法值都按未配置处理，不阻断界面启动。
 */
import { requestApi } from '../api/client';
import { hasWindow, normalizeLocale, readWindow, type Locale } from './core';

/** 浏览器形态读取语言配置的接口路径（相对 `/api`）。 */
export const LOCALE_CONFIG_ENDPOINT = '/locale';

/** 语言配置请求超时时间（毫秒）；后端不可用时尽快放弃，避免拖慢首屏。 */
export const LOCALE_CONFIG_TIMEOUT_MS = 1_000;

/** 桌面预加载桥接上读取语言配置的方法形状。 */
export interface LocaleBridge {
  /** 返回主进程解析出的桌面语言，避免 Chromium 语言与操作系统不同。 */
  getLocale?: () => Promise<string | null>;
}

/**
 * 读取并归一化执行目录配置的语言。
 * 桌面桥接存在 getLocale 时只信桥接；否则浏览器/开发态请求 `GET /api/locale`。
 * 任何异常、超时、非字符串或非 zh/en 标签都返回 null。
 */
export async function loadConfiguredLocale(windowLike: unknown = readWindow()): Promise<Locale | null> {
  const candidate = (windowLike as { tagHaven?: unknown } | undefined)?.tagHaven;
  const getter = (candidate as LocaleBridge | undefined)?.getLocale;
  if (typeof getter === 'function') {
    try {
      const raw = await getter.call(candidate);
      return normalizeLocale(raw);
    } catch {
      return null;
    }
  }
  if (!hasWindow()) {
    return null;
  }
  try {
    const response = await requestApi<{ locale?: unknown }>({
      method: 'GET',
      url: LOCALE_CONFIG_ENDPOINT,
      timeout: LOCALE_CONFIG_TIMEOUT_MS,
    });
    return normalizeLocale(response.data?.locale);
  } catch {
    return null;
  }
}
