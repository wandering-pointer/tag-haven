/**
 * 桌面壳的界面语言配置：读取执行目录下的 `locale.json`（或 `TAGHAVEN_LOCALE` 环境变量），
 * 解析出配置的原始语言标签，并据此选择主进程固定文案（窗口标题、目录选择框、启动失败提示）。
 *
 * 配置格式为 UTF-8 JSON 对象 `{ "locale": "zh-CN" }`，也接受已安装的语言包标识；
 * 文件缺失、不可读、超过大小上限、JSON/字段非法时一律视为未配置，不抛异常。
 * 本模块编译为 CommonJS 后被开发态主进程与便携版入口共同使用，不依赖工作区其它包。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 执行目录中的语言配置文件名。 */
export const LOCALE_CONFIG_FILE_NAME = 'locale.json';

/** 覆盖语言配置的环境变量名；与后端约定一致，由主进程传给托管的子进程。 */
export const LOCALE_ENV_NAME = 'TAGHAVEN_LOCALE';

/** 语言配置文件允许的最大字节数，避免读取异常的大文件。 */
const MAX_LOCALE_CONFIG_BYTES = 4096;

/** 语言标签最大长度。 */
const MAX_LOCALE_TAG_LENGTH = 35;

/** 语言标签格式：主语言 + 可选子标签，例如 zh、zh-CN、en-US、zh-Hans-CN。 */
const LOCALE_TAG_PATTERN = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/;

/** 外置语言包只携带纯文本，不向页面暴露文件路径。 */
export interface LanguagePack {
  locale: string;
  name: string;
  description: string;
  messages: Record<string, string>;
}

/** 限制启动时读取量，防止异常文件拖慢启动。 */
const MAX_PACK_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_NAME_LENGTH = 64;

/** 标准化语言标识，拒绝扩展字段及非法标签。 */
function canonicalTag(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_LOCALE_TAG_LENGTH || !LOCALE_TAG_PATTERN.test(value)) return null;
  try {
    const tag = new Intl.Locale(value.replace(/_/g, '-'));
    return tag.baseName === tag.toString() ? tag.baseName : null;
  } catch {
    return null;
  }
}

/** 只扫描指定目录的直接子文件，跳过链接、损坏包与重复标识。 */
export function readLanguagePacks(root: string): LanguagePack[] {
  const dir = path.join(root, 'languages');
  const packs: LanguagePack[] = [];
  let remaining = MAX_TOTAL_BYTES;
  try {
    if (!fs.lstatSync(dir).isDirectory()) return [];
    for (const file of fs.readdirSync(dir).sort()) {
      if (!file.endsWith('.json')) continue;
      const locale = canonicalTag(file.slice(0, -5));
      if (!locale || packs.some(p => p.locale === locale)) continue;
      try {
        const full = path.join(dir, file);
        const stat = fs.lstatSync(full);
        if (!stat.isFile() || stat.size > Math.min(remaining, MAX_PACK_BYTES)) continue;
        remaining -= stat.size;
        const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(full));
        const data = JSON.parse(text);
        if (canonicalTag(data?.locale) !== locale || typeof data.name !== 'string') continue;
        const name = data.name.trim();
        if (!name || name.length > MAX_NAME_LENGTH || /[\u0000-\u001f]/.test(name)) continue;
        if (!data.messages || typeof data.messages !== 'object' || Array.isArray(data.messages)) continue;
        const entries = Object.entries(data.messages).filter((item): item is [string, string] =>
          /^[a-zA-Z][\w-]*(?:\.[\w-]+)+$/.test(item[0]) && typeof item[1] === 'string' && !!item[1].trim());
        const description = typeof data.description === 'string' ? data.description.trim() : '';
        if (entries.length) packs.push({ locale, name, description, messages: Object.fromEntries(entries) });
      } catch {
        // 单个文件不可用时继续加载其他语言。
      }
    }
  } catch {
    // 无可用语言包时由启动入口报错。
  }
  return packs;
}

/** 未配置且无法识别系统语言时使用的兜底语言。 */
export const DEFAULT_FALLBACK_LOCALE = 'en-US';

/** 主进程固定文案键；页面文案由前端多语言资源负责。 */
export interface DesktopTexts {
  /** 主窗口标题。 */
  windowTitle: string;
  /** 系统目录选择框标题。 */
  selectDirectoryTitle: string;
  /** 便携版启动失败对话框标题。 */
  startupFailedTitle: string;
  /** 便携版启动失败对话框正文。 */
  startupFailedMessage: string;
}

/** 解析出的配置；`locale` 为 null 表示未配置或配置无效。 */
export interface LocaleConfigLookup {
  /** 配置文件中的原始语言标签（已去首尾空白）；无效时为 null。 */
  locale: string | null;
  /** 实际命中的文件路径；未找到任何候选文件时为 null。 */
  filePath: string | null;
}

/** 配置来源。 */
export type LocaleConfigSource = 'env' | 'file' | 'none';

/** 语言配置解析结果。 */
export interface LocaleResolution {
  /** 配置的原始语言标签；未配置或无效时为 null。 */
  locale: string | null;
  /** 配置来源：环境变量、配置文件或未配置。 */
  source: LocaleConfigSource;
  /** 命中的配置文件路径；来源不是文件时为 null。 */
  filePath: string | null;
}

/** 桌面主进程解析语言所需的运行环境信息。 */
export interface DesktopLocaleOptions {
  /** 是否处于打包/便携形态。 */
  packaged: boolean;
  /** 当前可执行文件路径；打包态取其上两级目录作为执行目录。 */
  execPath: string;
  /** 进程当前工作目录。 */
  cwd: string;
  /** Electron 应用目录（`app.getAppPath()`）。 */
  appPath: string;
  /** 仓库根目录；仅开发态使用。 */
  repoRoot: string;
  /** 环境变量表，默认读取 `process.env`。 */
  env?: NodeJS.ProcessEnv;
  /** 系统语言（如 `app.getLocale()`）；缺失时退回兜底语言。 */
  systemLocale?: string | null;
}

/** 桌面主进程一次解析得到的语言状态与文案。 */
export interface DesktopLocaleContext {
  /** 配置的原始语言标签；未配置或无效时为 null，经 IPC 原样提供给前端。 */
  configured: string | null;
  /** 主进程实际使用的归一语言：配置 > 系统语言 > 兜底。 */
  effective: string;
  /** 启动时读取的语言包快照。 */
  packs: LanguagePack[];
  /** 当前语言对应的主进程固定文案。 */
  texts: DesktopTexts;
  /** 配置来源。 */
  source: LocaleConfigSource;
  /** 命中的配置文件路径。 */
  filePath: string | null;
}

/**
 * 配置可引用任意标准语言标识，启动时再与实际语言包匹配。
 * 返回去空白后的原始字符串；无效时返回 null。
 */
export function parseLocaleTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > MAX_LOCALE_TAG_LENGTH) return null;
  if (!LOCALE_TAG_PATTERN.test(trimmed)) return null;
  return canonicalTag(trimmed) ? trimmed : null;
}

/** 先精确匹配，再查找相同语言、相同书写系统的可用包。 */
export function normalizeSupportedLocale(value: unknown, packs: LanguagePack[]): string | null {
  const tag = canonicalTag(value);
  if (tag === null) return null;
  if (packs.some(p => p.locale === tag)) return tag;
  const preferred = new Intl.Locale(tag).maximize();
  return packs.find(p => {
    const locale = new Intl.Locale(p.locale).maximize();
    return preferred.language === locale.language && preferred.script === locale.script;
  })?.locale ?? null;
}

/**
 * 读取单个 `locale.json` 并返回其中的原始 locale 字符串。
 * 文件不存在、不是普通文件、超过大小上限、带非法 JSON 或字段无效时返回 null。
 */
export function readLocaleConfigFile(filePath: string): string | null {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile() || stats.size > MAX_LOCALE_CONFIG_BYTES) return null;
    const rawText = fs.readFileSync(filePath, 'utf8');
    // 兼容 Windows 记事本可能写入的 UTF-8 BOM。
    const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parseLocaleTag((parsed as { locale?: unknown }).locale);
  } catch {
    return null;
  }
}

/**
 * 依次检查候选目录下的 `locale.json`：只认第一个存在的文件，该文件无效也不再向下回退。
 * 目录去重、去空；没有任何文件时返回空结果。
 */
export function findLocaleConfig(dirs: readonly string[]): LocaleConfigLookup {
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (typeof dir !== 'string' || dir.trim() === '') continue;
    const resolvedDir = path.resolve(dir);
    if (seen.has(resolvedDir)) continue;
    seen.add(resolvedDir);
    const filePath = path.join(resolvedDir, LOCALE_CONFIG_FILE_NAME);
    let exists = false;
    try {
      exists = fs.statSync(filePath).isFile();
    } catch {
      exists = false;
    }
    if (!exists) continue;
    return { locale: readLocaleConfigFile(filePath), filePath };
  }
  return { locale: null, filePath: null };
}

/**
 * 解析配置语言：有效的 `TAGHAVEN_LOCALE` 优先，其次候选目录中的 `locale.json`。
 * 无效的环境变量会被忽略并继续读取配置文件。
 */
export function resolveConfiguredLocale(options: {
  env?: NodeJS.ProcessEnv;
  dirs: readonly string[];
}): LocaleResolution {
  const envLocale = parseLocaleTag(options.env?.[LOCALE_ENV_NAME]);
  if (envLocale !== null) {
    return { locale: envLocale, source: 'env', filePath: null };
  }
  const found = findLocaleConfig(options.dirs);
  if (found.filePath === null) {
    return { locale: null, source: 'none', filePath: null };
  }
  return { locale: found.locale, source: 'file', filePath: found.filePath };
}

/**
 * 生成语言配置候选目录：打包/便携态先找可执行文件同级目录，再找应用目录与当前工作目录；
 * 开发态依次找应用目录、当前工作目录与仓库根目录。结果去空并去重。
 */
export function resolveLocaleSearchDirs(options: {
  packaged: boolean;
  execPath: string;
  cwd: string;
  appPath: string;
  repoRoot: string;
}): string[] {
  const candidates = options.packaged
    ? [path.dirname(options.execPath), options.appPath, options.cwd]
    : [options.appPath, options.cwd, options.repoRoot];
  const result: string[] = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue;
    const resolved = path.resolve(candidate);
    if (!result.includes(resolved)) result.push(resolved);
  }
  return result;
}

/** 选择主进程实际使用的语言：配置 > 系统语言 > 兜底语言。 */
export function resolveDesktopLocale(
  configLocale: string | null,
  systemLocale: string | null | undefined,
  packs: LanguagePack[],
): string {
  if (!packs.length) throw new Error('No valid language packs in languages/');
  return (
    normalizeSupportedLocale(configLocale, packs) ??
    normalizeSupportedLocale(systemLocale, packs) ??
    packs.find(p => p.locale === DEFAULT_FALLBACK_LOCALE)?.locale ?? packs[0].locale
  );
}

/** 主进程与页面使用相同的磁盘快照，不再保留内部语言包。 */
export function getDesktopTexts(pack: LanguagePack, fallback: LanguagePack): DesktopTexts {
  const messages = { ...fallback.messages, ...pack.messages };
  return {
    windowTitle: messages['app.title'] ?? 'TagHaven',
    selectDirectoryTitle: messages['desktop.selectDirectoryTitle'] ?? 'TagHaven',
    startupFailedTitle: messages['desktop.startupFailedTitle'] ?? 'TagHaven',
    startupFailedMessage: messages['desktop.startupFailedMessage'] ?? 'desktop.startupFailedMessage',
  };
}

/**
 * 解析桌面壳的语言上下文：读取配置、选择有效语言并准备主进程文案。
 * 供开发态主进程与便携版入口在应用就绪后调用。
 */
export function resolveDesktopLocaleContext(options: DesktopLocaleOptions): DesktopLocaleContext {
  const dirs = resolveLocaleSearchDirs(options);
  const root = options.packaged ? path.dirname(options.execPath) : options.repoRoot;
  const packs = root ? readLanguagePacks(root) : [];
  const resolution = resolveConfiguredLocale({ env: options.env, dirs });
  const effective = resolveDesktopLocale(resolution.locale, options.systemLocale, packs);
  const fallback = packs.find(p => p.locale === DEFAULT_FALLBACK_LOCALE) ?? packs[0];
  const pack = packs.find(p => p.locale === effective) ?? fallback;
  const texts = getDesktopTexts(pack, fallback);
  return {
    packs,
    configured: resolution.locale,
    effective,
    texts,
    source: resolution.source,
    filePath: resolution.filePath,
  };
}
