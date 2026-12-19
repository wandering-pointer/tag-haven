/**
 * 外观与设置页的全局状态：亮暗主题偏好、实际生效主题与设置页开关。
 *
 * 主题偏好同时写入 localStorage 与同站 Cookie：localStorage 按来源（含端口）隔离，
 * 独立版每次启动可能换用随机端口，Cookie 只按主机共享，可在不同端口间保留上次选择。
 * 读取时优先 localStorage，缺失或值非法时退回 Cookie。
 * 生效方式是在 `html` 元素上添加 `dark` 类，暗色变量见 `theme.css`。
 */
import { reactive } from 'vue';

/** 主题偏好：始终亮色、始终暗黑或跟随系统。 */
export type ThemePreference = 'light' | 'dark' | 'system';

/** 实际生效的主题。 */
export type ResolvedTheme = 'light' | 'dark';

/** 主题偏好在 localStorage 中的键名。 */
export const THEME_STORAGE_KEY = 'taghaven:theme';

/** 主题偏好在 Cookie 中的名称；Cookie 不区分端口，供独立版随机端口间共用。 */
export const THEME_COOKIE_NAME = 'taghaven-theme';

/** 默认主题偏好：保留原有亮色界面，由用户在设置中主动切换。 */
const DEFAULT_THEME_PREFERENCE: ThemePreference = 'light';

/** 主题偏好 Cookie 的有效期（秒），保持一年。 */
const THEME_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

/** 系统暗色外观媒体查询。 */
const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)';

/** 合法的主题偏好取值，用于过滤存储里的脏数据。 */
const THEME_PREFERENCES: readonly ThemePreference[] = ['light', 'dark', 'system'];

/**
 * 全局外观状态：设置页与根组件共享同一个响应式对象。
 * `settingsOpen` 由任意入口通过 `openSettings()` 打开，由设置面板关闭。
 */
export const appearance = reactive<{
  /** 用户选择的主题偏好。 */
  preference: ThemePreference;
  /** 当前实际生效的亮暗主题。 */
  resolvedTheme: ResolvedTheme;
  /** 设置面板是否打开。 */
  settingsOpen: boolean;
}>({
  preference: DEFAULT_THEME_PREFERENCE,
  resolvedTheme: 'light',
  settingsOpen: false,
});

/** 判断一个值是否是合法的主题偏好。 */
export function isThemePreference(value: unknown): value is ThemePreference {
  return typeof value === 'string' && (THEME_PREFERENCES as readonly string[]).includes(value);
}

/** 当前是否运行在浏览器环境；Node 测试与构建期没有 window。 */
function hasWindow(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

/** 读取 localStorage 中保存的主题偏好；存储不可用或值非法时返回 null。 */
function readStoredPreference(): ThemePreference | null {
  if (!hasWindow()) {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** 从同站 Cookie 读取主题偏好；没有 Cookie 或值非法时返回 null。 */
function readCookiePreference(): ThemePreference | null {
  if (!hasWindow()) {
    return null;
  }
  try {
    const prefix = `${THEME_COOKIE_NAME}=`;
    for (const part of document.cookie.split(';')) {
      const item = part.trim();
      if (!item.startsWith(prefix)) {
        continue;
      }
      const raw = decodeURIComponent(item.slice(prefix.length));
      return isThemePreference(raw) ? raw : null;
    }
  } catch {
    // Cookie 不可读（例如受限环境）时按未保存处理。
  }
  return null;
}

/** 读取用户上次保存的主题偏好，优先 localStorage，其次同站 Cookie。 */
function readThemePreference(): ThemePreference {
  return readStoredPreference() ?? readCookiePreference() ?? DEFAULT_THEME_PREFERENCE;
}

/** 把主题偏好写入 localStorage；失败时静默忽略，仍以本次会话为准。 */
function writeStoredPreference(preference: ThemePreference): void {
  if (!hasWindow()) {
    return;
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // 隐私模式或存储被禁用时不阻断切换。
  }
}

/** 把主题偏好写入同站 Cookie，供独立版随机端口沿用。 */
function writeCookiePreference(preference: ThemePreference): void {
  if (!hasWindow()) {
    return;
  }
  try {
    const value = encodeURIComponent(preference);
    document.cookie = `${THEME_COOKIE_NAME}=${value}; Path=/; Max-Age=${THEME_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`;
  } catch {
    // Cookie 被禁用时不影响当前页面切换。
  }
}

/** 当前系统外观是否为暗色。 */
function systemPrefersDark(): boolean {
  return hasWindow() && window.matchMedia(DARK_MEDIA_QUERY).matches;
}

/** 根据偏好与系统外观计算实际生效的主题。 */
export function resolveTheme(preference: ThemePreference, systemDark: boolean): ResolvedTheme {
  if (preference === 'dark') {
    return 'dark';
  }
  if (preference === 'light') {
    return 'light';
  }
  return systemDark ? 'dark' : 'light';
}

/** 把生效主题写到根元素：`html.dark` 驱动全部暗色变量。 */
function applyResolvedTheme(resolved: ResolvedTheme): void {
  if (!hasWindow()) {
    return;
  }
  const root = document.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  root.dataset.theme = resolved;
}

/** 重新按当前偏好与系统外观计算并应用生效主题。 */
function refreshResolvedTheme(): void {
  const resolved = resolveTheme(appearance.preference, systemPrefersDark());
  appearance.resolvedTheme = resolved;
  applyResolvedTheme(resolved);
}

/**
 * 切换主题偏好：立即应用并持久化到 localStorage 与 Cookie。
 * 传入非法值时忽略，避免存储被写入未知值。
 */
export function setThemePreference(preference: ThemePreference): void {
  if (!isThemePreference(preference)) {
    return;
  }
  appearance.preference = preference;
  writeStoredPreference(preference);
  writeCookiePreference(preference);
  refreshResolvedTheme();
}

/** 打开设置面板；由工作台入口与项目选择页入口调用。 */
export function openSettings(): void {
  appearance.settingsOpen = true;
}

/** 关闭设置面板。 */
export function closeSettings(): void {
  appearance.settingsOpen = false;
}

/** 系统外观变化时，仅在「跟随系统」偏好下刷新生效主题。 */
function onSystemThemeChange(): void {
  if (appearance.preference === 'system') {
    refreshResolvedTheme();
  }
}

/** 同一来源的其他页面修改主题时同步当前页面；Cookie 由修改方写入。 */
function onStorageChange(event: StorageEvent): void {
  if (event.key !== THEME_STORAGE_KEY || !isThemePreference(event.newValue)) {
    return;
  }
  appearance.preference = event.newValue;
  refreshResolvedTheme();
}

/** 是否已经完成初始化，避免重复注册监听。 */
let initialized = false;

/**
 * 初始化外观：读取已保存偏好、应用到根元素并监听系统外观与同源页面变更。
 * 入口组件在挂载前调用一次；Node 环境下安全跳过。
 */
export function initAppearance(): void {
  if (initialized || !hasWindow()) {
    return;
  }
  initialized = true;
  appearance.preference = readThemePreference();
  refreshResolvedTheme();
  window.matchMedia(DARK_MEDIA_QUERY).addEventListener('change', onSystemThemeChange);
  window.addEventListener('storage', onStorageChange);
}
