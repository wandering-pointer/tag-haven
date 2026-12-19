/**
 * 服务端界面语言配置：解析 `TAGHAVEN_LOCALE` 环境变量或执行目录下的 `locale.json`。
 *
 * 供普通 Web/独立服务模式读取本机配置；Electron 托管态由桌面主进程读取配置并通过环境变量传入，
 * 服务端不再读取自身工作目录，避免误用后端目录里残留的 locale.json。
 * 文件格式为 UTF-8 JSON 对象 `{ "locale": "zh-CN" }`，可用语言由页面按磁盘包判断；
 * 缺失、不可读、超限或无效时返回 null，不抛异常。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 执行目录中的语言配置文件名。 */
export const LOCALE_CONFIG_FILE_NAME = 'locale.json';

/** 覆盖语言配置的环境变量名；与桌面主进程约定一致。 */
export const LOCALE_ENV_NAME = 'TAGHAVEN_LOCALE';

/** 语言配置文件允许的最大字节数，避免读取异常的大文件。 */
const MAX_LOCALE_CONFIG_BYTES = 4096;

/** 语言标签最大长度。 */
const MAX_LOCALE_TAG_LENGTH = 35;

/** 语言标签格式：主语言 + 可选子标签，例如 zh、zh-CN、en-US、zh-Hans-CN。 */
const LOCALE_TAG_PATTERN = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/;

/** 配置文件查找结果。 */
export interface LocaleConfigLookup {
  /** 配置文件中的原始语言标签（已去首尾空白）；无效时为 null。 */
  locale: string | null;
  /** 实际命中的文件路径；未找到任何候选文件时为 null。 */
  filePath: string | null;
}

/** 配置来源。 */
export type LocaleConfigSource = 'env' | 'file' | 'none';

/** 服务端语言配置解析结果。 */
export interface ServerLocaleResolution {
  /** 配置的原始语言标签；未配置或无效时为 null。 */
  locale: string | null;
  /** 配置来源：环境变量、配置文件或未配置。 */
  source: LocaleConfigSource;
  /** 命中的配置文件路径；来源不是文件时为 null。 */
  filePath: string | null;
}

/**
 * 解析语言标签，不限制翻译包语种。
 * 返回去空白后的原始字符串；无效时返回 null。
 */
export function parseLocaleTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > MAX_LOCALE_TAG_LENGTH) return null;
  if (!LOCALE_TAG_PATTERN.test(trimmed)) return null;
  try {
    const tag = new Intl.Locale(trimmed.replace(/_/g, '-'));
    return tag.baseName === tag.toString() ? trimmed : null;
  } catch {
    return null;
  }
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
 * 解析服务端语言配置：有效的 `TAGHAVEN_LOCALE` 优先；Electron 托管态只认环境变量；
 * 普通服务模式再读取当前工作目录与服务端资源根目录下的 `locale.json`。
 */
export function resolveServerLocale(options: {
  env?: NodeJS.ProcessEnv;
  cwd: string;
  resourceRoot: string;
  appMode?: string | null;
}): ServerLocaleResolution {
  const envLocale = parseLocaleTag(options.env?.[LOCALE_ENV_NAME]);
  if (envLocale !== null) {
    return { locale: envLocale, source: 'env', filePath: null };
  }
  if (options.appMode === 'electron') {
    return { locale: null, source: 'none', filePath: null };
  }
  const found = findLocaleConfig([options.cwd, options.resourceRoot]);
  if (found.filePath === null) {
    return { locale: null, source: 'none', filePath: null };
  }
  return { locale: found.locale, source: 'file', filePath: found.filePath };
}
