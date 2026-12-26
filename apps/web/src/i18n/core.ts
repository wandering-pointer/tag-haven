/**
 * 多语言核心：语言集合、优先级解析、响应式状态、持久化与翻译函数。
 *
 * 解析优先级：设置项显式选择 > 执行目录配置（locale.json，经桥接或接口传入）
 * > 系统语言 > 英语。配置读取在 config.ts，避免与请求客户端互相依赖。
 */
import { APP_VERSION } from '../version';
import { reactive } from 'vue';
import type { MessageKey } from './messages';

/** 支持的界面语言。 */
export type Locale = string;

/** 语言偏好：显式选择某种语言，或跟随配置与系统。 */
export type LocalePreference = 'system' | Locale;

/** 文案插值参数。 */
export type MessageParams = Record<string, string | number>;

/** 无法确定语言时的兜底语言。 */
export const DEFAULT_LOCALE: Locale = 'en-US';

/** 语言偏好在 localStorage 中的键名。 */
export const LOCALE_STORAGE_KEY = 'taghaven:locale';

/** 语言偏好在 Cookie 中的名称；Cookie 不区分端口，供独立版随机端口间共用。 */
export const LOCALE_COOKIE_NAME = 'taghaven-locale';

/** 语言偏好 Cookie 的有效期（秒），保持一年。 */
const LOCALE_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

/** 只登记本次启动读取到的语言包，设置页按安装顺序展示。 */
export const languagePacks = new Map<string, {
  name: string;
  description: string;
  messages: Map<string, string>;
}>();

/** 插值占位符，例如 `{count}`。 */
const PLACEHOLDER_PATTERN = /\{(\w+)\}/g;

/** 比对参数名称，允许调整顺序，防止漏掉文件名、数量等关键信息。 */
function placeholders(text: string): string {
  return (text.match(PLACEHOLDER_PATTERN) ?? []).sort().join('');
}

/** 挂载前校验快照，丢弃非法值和参数不匹配的翻译。 */
export function installLanguagePacks(snapshot: unknown): void {
  languagePacks.clear();
  if (!Array.isArray(snapshot)) return;
  for (const pack of snapshot) {
    if (typeof pack?.locale !== 'string' || typeof pack.name !== 'string' || !pack.name.trim()) continue;
    const { locale, messages } = pack;
    if (languagePacks.has(locale)) continue;
    try {
      if (new Intl.Locale(locale).baseName !== locale || locale === 'system') continue;
    } catch {
      continue;
    }
    if (!messages || typeof messages !== 'object' || Array.isArray(messages)) continue;
    const valid = new Map<string, string>();
    for (const [key, text] of Object.entries(messages)) {
      if (/^[a-zA-Z][\w-]*(?:\.[\w-]+)+$/.test(key) && typeof text === 'string' && text.trim()) valid.set(key, text);
    }
    if (!valid.size) continue;
    const description = typeof pack.description === 'string' ? pack.description.trim() : '';
    languagePacks.set(locale, { name: pack.name.trim(), description: description || locale, messages: valid });
  }
  const reference = languagePacks.get(DEFAULT_LOCALE)?.messages;
  if (!reference) return;
  for (const [locale, pack] of languagePacks) {
    for (const [key, text] of pack.messages) {
      const original = reference.get(key);
      if (original && placeholders(original) !== placeholders(text)) pack.messages.delete(key);
    }
    if (!pack.messages.size) languagePacks.delete(locale);
  }
}

/** 英语不存在时使用首个可用包；无包时初始化入口拒绝挂载。 */
function fallbackLocale(): string {
  return languagePacks.has(DEFAULT_LOCALE) ? DEFAULT_LOCALE : languagePacks.keys().next().value ?? DEFAULT_LOCALE;
}

/** 多语言全局状态：设置页、根组件与数据层共享同一个响应式对象。 */
export interface LocaleState {
  /** 用户显式选择；未选择过时为跟随系统。 */
  preference: LocalePreference;
  /** 执行目录配置解析出的语言；未配置或无效时为 null。 */
  configured: Locale | null;
  /** 系统语言解析结果；无法识别时为 null。 */
  system: Locale | null;
  /** 当前实际生效的语言。 */
  locale: Locale;
}

/** 读取全局 window；没有时返回 undefined（Node 环境与测试）。 */
export function readWindow(): unknown {
  return (globalThis as { window?: unknown }).window;
}

/** 当前是否运行在浏览器环境；Node 测试与构建期没有 window。 */
export function hasWindow(): boolean {
  const win = readWindow();
  return typeof win === 'object' && win !== null && typeof (win as { document?: unknown }).document === 'object';
}

/** 读取运行环境的语言列表，优先 navigator.languages，其次 navigator.language。 */
function readNavigatorLanguages(): readonly string[] {
  if (!hasWindow()) {
    return [];
  }
  const navigatorLike = (readWindow() as { navigator?: { languages?: unknown; language?: unknown } })
    .navigator;
  if (!navigatorLike) {
    return [];
  }
  const languages: string[] = [];
  if (Array.isArray(navigatorLike.languages)) {
    for (const item of navigatorLike.languages) {
      if (typeof item === 'string') {
        languages.push(item);
      }
    }
  }
  if (typeof navigatorLike.language === 'string') {
    languages.push(navigatorLike.language);
  }
  return languages;
}

/**
 * 把外部传入的语言标签归一化为支持的语言。
 * 通过地区推断中文书写系统，避免把繁体中文识别成简体中文。
 */
export function normalizeLocale(value: unknown): Locale | null {
  if (typeof value !== 'string') {
    return null;
  }
  const tag = value.trim().toLowerCase().replace(/_/g, '-');
  if (tag === '') {
    return null;
  }
  try {
    const parsed = new Intl.Locale(tag);
    if (languagePacks.has(parsed.baseName)) return parsed.baseName;
    const locale = parsed.maximize();
    for (const code of languagePacks.keys()) {
      const candidate = new Intl.Locale(code).maximize();
      if (candidate.language === locale.language && candidate.script === locale.script) return code;
    }
  } catch {
    return null;
  }
  return null;
}

/** 只取首选语言，不支持时由调用方回退英语。 */
export function detectSystemLocale(languages: readonly string[] | undefined): Locale | null {
  return normalizeLocale(languages?.[0]);
}

/** 判断一个值是否是合法的语言偏好。 */
export function isLocalePreference(value: unknown): value is LocalePreference {
  return typeof value === 'string' && (value === 'system' || languagePacks.has(value));
}

/**
 * 按约定优先级解析实际生效语言：
 * 设置项显式选择 > 执行目录配置 > 系统语言 > 英语。
 */
export function resolveLocale(
  preference: LocalePreference,
  configured: Locale | null,
  system: Locale | null,
): Locale {
  if (preference !== 'system') {
    return isLocalePreference(preference) ? preference : fallbackLocale();
  }
  return normalizeLocale(configured) ?? normalizeLocale(system) ?? fallbackLocale();
}

/** 把模板里的 `{name}` 占位符替换为参数值；缺少的参数保留原样。 */
export function interpolate(template: string, params?: MessageParams): string {
  if (!params) {
    return template;
  }
  return template.replace(PLACEHOLDER_PATTERN, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

/** 按指定语言翻译文案；未知键原样返回，缺少的文案回退为键名。 */
export function translate(locale: Locale, key: MessageKey, params?: MessageParams): string {
  const template = languagePacks.get(locale)?.messages.get(key) ??
    languagePacks.get(fallbackLocale())?.messages.get(key) ?? key;
  return interpolate(template, params);
}

/** 读取当前系统语言。 */
function currentSystemLocale(): Locale | null {
  return detectSystemLocale(readNavigatorLanguages());
}

/** 初始状态：同步取当前系统语言，保证首屏不等待配置请求。 */
const initialSystemLocale = currentSystemLocale();

/** 全局多语言状态。 */
export const localeState = reactive<LocaleState>({
  preference: 'system',
  configured: null,
  system: initialSystemLocale,
  locale: resolveLocale('system', null, initialSystemLocale),
});

/** 翻译当前界面语言下的文案。在模板与响应式计算中读取 localeState，语言切换会自动刷新。 */
export function t(key: MessageKey, params?: MessageParams): string {
  return translate(localeState.locale, key, params);
}

/** 读取 localStorage 中保存的语言偏好；存储不可用或值非法时返回 null。 */
function readStoredPreference(): LocalePreference | null {
  if (!hasWindow()) {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    return isLocalePreference(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** 从同站 Cookie 读取语言偏好；没有 Cookie 或值非法时返回 null。 */
function readCookiePreference(): LocalePreference | null {
  if (!hasWindow()) {
    return null;
  }
  try {
    const prefix = `${LOCALE_COOKIE_NAME}=`;
    for (const part of document.cookie.split(';')) {
      const item = part.trim();
      if (!item.startsWith(prefix)) {
        continue;
      }
      const raw = decodeURIComponent(item.slice(prefix.length));
      return isLocalePreference(raw) ? raw : null;
    }
  } catch {
    // Cookie 不可读（例如受限环境）时按未保存处理。
  }
  return null;
}

/** 读取用户上次保存的语言偏好，优先 localStorage，其次同站 Cookie；没有则跟随系统。 */
export function readLocalePreference(): LocalePreference {
  return readStoredPreference() ?? readCookiePreference() ?? 'system';
}

/** 把语言偏好写入 localStorage；失败时静默忽略，仍以本次会话为准。 */
function writeStoredPreference(preference: LocalePreference): void {
  if (!hasWindow()) {
    return;
  }
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, preference);
  } catch {
    // 隐私模式或存储被禁用时不阻断切换。
  }
}

/** 把语言偏好写入同站 Cookie，供独立版随机端口沿用。 */
function writeCookiePreference(preference: LocalePreference): void {
  if (!hasWindow()) {
    return;
  }
  try {
    const value = encodeURIComponent(preference);
    document.cookie = `${LOCALE_COOKIE_NAME}=${value}; Path=/; Max-Age=${LOCALE_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`;
  } catch {
    // Cookie 被禁用时不影响当前页面切换。
  }
}

/** 把当前语言写到根元素与页面标题：`html.lang`、`data-locale` 与 `document.title`。 */
export function applyDocumentLocale(): void {
  if (!hasWindow()) {
    return;
  }
  const root = document.documentElement;
  root.lang = localeState.locale;
  root.dataset.locale = localeState.locale;
  document.title = `${translate(localeState.locale, 'app.title')} ${APP_VERSION}`;
}

/** 按当前偏好、配置与系统语言重算生效语言并同步到文档。 */
export function refreshLocale(): Locale {
  localeState.locale = resolveLocale(
    localeState.preference,
    localeState.configured,
    localeState.system,
  );
  applyDocumentLocale();
  return localeState.locale;
}

/** 切换语言偏好：立即应用并持久化到 localStorage 与 Cookie；非法值忽略。 */
export function setLocalePreference(preference: LocalePreference): void {
  if (!isLocalePreference(preference)) {
    return;
  }
  localeState.preference = preference;
  writeStoredPreference(preference);
  writeCookiePreference(preference);
  refreshLocale();
}

/** 更新执行目录配置解析结果并刷新；供配置加载与测试使用。 */
export function setConfiguredLocale(configured: Locale | null): void {
  localeState.configured = configured;
  refreshLocale();
}

/** 更新系统语言并刷新；供初始化、系统语言变化与测试使用。 */
export function setSystemLocale(system: Locale | null): void {
  localeState.system = system;
  refreshLocale();
}

/** 同源其他页面修改语言偏好时同步当前页面；Cookie 由修改方写入。 */
function onStorageChange(event: StorageEvent): void {
  if (event.key !== LOCALE_STORAGE_KEY || !isLocalePreference(event.newValue)) {
    return;
  }
  localeState.preference = event.newValue;
  refreshLocale();
}

/** 系统语言变化时刷新系统语言；配置或显式选择仍按优先级生效。 */
function onSystemLanguageChange(): void {
  localeState.system = currentSystemLocale();
  refreshLocale();
}

/** 已注册环境监听的 window 引用，避免同一窗口重复绑定；测试替换 window 后需重新绑定。 */
let listenersWindow: unknown = null;

/**
 * 初始化多语言：读取已保存偏好、系统语言并刷新文档；注册存储与系统语言监听。
 * 不读取执行目录配置，配置加载由 index.ts 的 initI18n 编排；Node 环境安全跳过。
 */
export function initLocaleState(): void {
  if (!hasWindow()) {
    return;
  }
  localeState.system = currentSystemLocale();
  localeState.preference = readLocalePreference();
  refreshLocale();
  if (listenersWindow !== window) {
    listenersWindow = window;
    window.addEventListener('storage', onStorageChange);
    window.addEventListener('languagechange', onSystemLanguageChange);
  }
}
