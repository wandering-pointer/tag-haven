/**
 * 多语言模块统一入口：导出核心 API，并编排启动时的配置读取。
 */
export {
  DEFAULT_LOCALE,
  LOCALE_COOKIE_NAME,
  LOCALE_STORAGE_KEY,
  applyDocumentLocale,
  detectSystemLocale,
  hasWindow,
  initLocaleState,
  interpolate,
  isLocalePreference,
  languagePacks,
  localeState,
  normalizeLocale,
  readLocalePreference,
  refreshLocale,
  resolveLocale,
  setConfiguredLocale,
  setLocalePreference,
  setSystemLocale,
  t,
  translate,
  type Locale,
  type LocalePreference,
  type LocaleState,
  type MessageParams,
} from './core';
export { LOCALE_CONFIG_ENDPOINT, LOCALE_CONFIG_TIMEOUT_MS, loadConfiguredLocale } from './config';
export type { MessageKey } from './messages';

import { initLocaleState, installLanguagePacks, languagePacks, localeState, refreshLocale } from './core';
import { loadConfiguredLocale } from './config';

/**
 * 启动多语言：先同步应用已保存偏好与系统语言，再异步读取执行目录配置并刷新。
 * 读取配置失败不阻止挂载。
 */
export async function initI18n(loadWebPacks?: () => Promise<unknown>): Promise<void> {
  // 先安装外部词典，否则上次保存的外置语言会被当作无效偏好。
  try {
    const bridge = typeof window !== 'undefined' ? window.tagHaven : undefined;
    installLanguagePacks(bridge?.getLanguagePacks ? await bridge.getLanguagePacks() : await loadWebPacks?.());
  } catch {
    installLanguagePacks([]);
  }
  if (!languagePacks.size) throw new Error('No valid language packs in languages/');
  initLocaleState();
  let configured: Awaited<ReturnType<typeof loadConfiguredLocale>> = null;
  try {
    configured = await loadConfiguredLocale();
  } catch {
    configured = null;
  }
  localeState.configured = configured;
  refreshLocale();
}
