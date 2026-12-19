/**
 * 项目清单与逐文件元数据的类型、校验、规范化与 JSON 编解码。
 *
 * 本模块是纯函数模块：只处理内存中的值，不读写文件系统、不访问数据库、不依赖进程状态。
 * 格式依据见 docs/设计/元数据模型.md；名称比较键规则见同一文档的「项目清单」一节。
 */

/** 当前支持并写出的元数据格式代次。 */
export const METADATA_FORMAT_VERSION = 2;

/** 由校验函数收集到的单条问题，`path` 指向输入中的具体位置，例如 `$.tags[0].name`。 */
export interface MetadataIssue {
  readonly path: string;
  readonly message: string;
}

/**
 * 元数据校验失败。继承 Error，携带全部校验问题；不附带 HTTP 状态码，
 * 由接入层按业务规则转换。
 */
export class MetadataValidationError extends Error {
  /** 全部校验问题，至少一条。 */
  readonly issues: readonly MetadataIssue[];

  constructor(issues: readonly MetadataIssue[]) {
    const first = issues[0];
    const detail = first === undefined ? '未知校验错误' : `${first.path}：${first.message}`;
    const summary =
      issues.length > 1 ? `元数据校验失败（共 ${issues.length} 项）：${detail}` : `元数据校验失败：${detail}`;
    super(summary);
    this.name = 'MetadataValidationError';
    this.issues = issues;
  }
}

/** 标签颜色：浅色与深色界面各自的底色与前景色，四个取值均为六位十六进制颜色。 */
export interface TagColor {
  /** 基础色，六位 #HEX。 */
  base: string;
  /** 浅色界面配色。 */
  light: {
    /** 浅色背景色，六位 #HEX。 */
    bg: string;
    /** 浅色前景色，六位 #HEX。 */
    fg: string;
  };
  /** 深色界面配色。 */
  dark: {
    /** 深色背景色，六位 #HEX。 */
    bg: string;
    /** 深色前景色，六位 #HEX。 */
    fg: string;
  };
}

/** 预设标签：清单中的可复用标签；文件标签按名称独立保存，不随预设增删改变化。 */
export interface Tag {
  id: string;
  name: string;
  /** 可选标签配色；未设置时不出现该字段。 */
  color?: TagColor;
}

/** 快捷组：有序的标签标识列表，数组顺序与组内顺序均是展示顺序。 */
export interface TagGroup {
  id: string;
  name: string;
  tagIds: string[];
}

/** 项目清单：保存项目配置、预设标签与快捷组，整份原子替换。 */
export interface ProjectManifest {
  formatVersion: number;
  projectId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  name: string;
  tags: Tag[];
  groups: TagGroup[];
}

/** 最近一次确认的原件观察值。`sizeBytes` 用十进制字符串避免超过安全整数的精度损失。 */
export interface FileObservation {
  sizeBytes: string;
  modifiedAt: string;
  sha256?: string;
}

/** 网页采集来源。`url` 必须是去掉凭据的 HTTP(S) 地址。 */
export interface FileSource {
  captureId: string;
  title: string;
  url: string;
  capturedAt: string;
}

/** 逐文件文档：一份文档代表文件根下一个受管位置上的文件。 */
export interface FileMetadata {
  formatVersion: number;
  projectId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  fileId: string;
  relativePath: string;
  /** 文件独立持有的标签名称，按首次出现顺序保存，不引用预设。 */
  tags: string[];
  /** 可选的个人备注，已去掉首尾空白；空备注不写出该字段。 */
  note?: string;
  observation?: FileObservation;
  source?: FileSource;
}

/** 普通对象类型，用于在运行时校验 JSON 结构。 */
type PlainObject = Record<string, unknown>;

/** 字段名常量，避免在多个位置重复手写字符串。 */
const FIELD_FORMAT_VERSION = 'formatVersion';
const FIELD_PROJECT_ID = 'projectId';
const FIELD_REVISION = 'revision';
const FIELD_CREATED_AT = 'createdAt';
const FIELD_UPDATED_AT = 'updatedAt';
const FIELD_NAME = 'name';
const FIELD_TAGS = 'tags';
const FIELD_GROUPS = 'groups';
const FIELD_ID = 'id';
/** 旧清单遗留的停用标记字段；仅在读取时兼容，新写出的清单不再包含它。 */
const FIELD_RETIRED = 'retired';
const FIELD_TAG_IDS = 'tagIds';
const FIELD_COLOR = 'color';
const FIELD_LIGHT = 'light';
const FIELD_DARK = 'dark';
const FIELD_BASE = 'base';
const FIELD_BG = 'bg';
const FIELD_FG = 'fg';
const FIELD_FILE_ID = 'fileId';
const FIELD_RELATIVE_PATH = 'relativePath';
const FIELD_NOTE = 'note';
const FIELD_OBSERVATION = 'observation';
const FIELD_SOURCE = 'source';
const FIELD_SIZE_BYTES = 'sizeBytes';
const FIELD_MODIFIED_AT = 'modifiedAt';
const FIELD_SHA256 = 'sha256';
const FIELD_CAPTURE_ID = 'captureId';
const FIELD_TITLE = 'title';
const FIELD_URL = 'url';
const FIELD_CAPTURED_AT = 'capturedAt';

/** 清单允许的字段集合。 */
const MANIFEST_KEYS: ReadonlySet<string> = new Set([
  FIELD_FORMAT_VERSION,
  FIELD_PROJECT_ID,
  FIELD_REVISION,
  FIELD_CREATED_AT,
  FIELD_UPDATED_AT,
  FIELD_NAME,
  FIELD_TAGS,
  FIELD_GROUPS,
]);

/** 标签允许的字段集合；含旧清单兼容字段 `retired`，读取时剔除已停用项。 */
const TAG_KEYS: ReadonlySet<string> = new Set([FIELD_ID, FIELD_NAME, FIELD_COLOR, FIELD_RETIRED]);

/** 标签颜色允许的字段集合。 */
const COLOR_KEYS: ReadonlySet<string> = new Set([FIELD_BASE, FIELD_LIGHT, FIELD_DARK]);

/** 标签颜色内浅色或深色配色允许的字段集合。 */
const COLOR_PAIR_KEYS: ReadonlySet<string> = new Set([FIELD_BG, FIELD_FG]);

/** 快捷组允许的字段集合。 */
const GROUP_KEYS: ReadonlySet<string> = new Set([FIELD_ID, FIELD_NAME, FIELD_TAG_IDS]);

/** 逐文件文档允许的字段集合。 */
const FILE_METADATA_KEYS: ReadonlySet<string> = new Set([
  FIELD_FORMAT_VERSION,
  FIELD_PROJECT_ID,
  FIELD_REVISION,
  FIELD_CREATED_AT,
  FIELD_UPDATED_AT,
  FIELD_FILE_ID,
  FIELD_RELATIVE_PATH,
  FIELD_TAGS,
  FIELD_NOTE,
  FIELD_OBSERVATION,
  FIELD_SOURCE,
]);

/** 观察值允许的字段集合。 */
const OBSERVATION_KEYS: ReadonlySet<string> = new Set([
  FIELD_SIZE_BYTES,
  FIELD_MODIFIED_AT,
  FIELD_SHA256,
]);

/** 来源允许的字段集合。 */
const SOURCE_KEYS: ReadonlySet<string> = new Set([
  FIELD_CAPTURE_ID,
  FIELD_TITLE,
  FIELD_URL,
  FIELD_CAPTURED_AT,
]);

/** 可打印 JSON 的缩进空格数。 */
const JSON_INDENT = 2;

/** 毫秒固定为 3 位十进制数字。 */
const MILLISECOND_DIGITS = 3;

/** UUID 文本格式，不限定版本与变体；解析后统一小写。 */
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 带 Z 的 UTC 日期时间，允许 0 到 3 位小数秒；不接受时区偏移。 */
const UTC_DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

/** Unicode 控制字符（Cc 类别）。 */
const CONTROL_CHARACTER_PATTERN = /\p{Cc}/u;

/** 非负十进制整数字符串的规范写法：0 或不带前导零的正整数。 */
const NON_NEGATIVE_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]*)$/;

/** SHA-256 摘要：64 位小写十六进制。 */
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** HTTP(S) 地址前缀，必须有显式协议与主机部分。 */
const HTTP_URL_PREFIX_PATTERN = /^https?:\/\//i;

/** URL 授权段（协议与首个斜杠、问号、井号之间）出现 `@`，无论凭据是否为空都拒绝。 */
const URL_AUTHORITY_USERINFO_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*@/;

/** 空白或控制字符，用于 URL 的严格校验。 */
const URL_FORBIDDEN_CHARACTER_PATTERN = /[\s\p{Cc}]/u;

/** 六位十六进制颜色写法，必须以 # 开头。 */
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

/** 备注禁止的控制字符：除制表、换行与回车外的全部 C0/C1 控制字符。 */
const NOTE_FORBIDDEN_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** 元数据结构校验使用的固定文字，避免散落的提示文案。 */
const MESSAGE_VALUE_OBJECT = '必须为对象';
const MESSAGE_REQUIRED_STRING = '必须为字符串';
const MESSAGE_REQUIRED_BOOLEAN = '必须为布尔值';
const MESSAGE_REQUIRED_ARRAY = '必须为数组';
const MESSAGE_MISSING_FIELD = '缺少必填字段';
const MESSAGE_UNKNOWN_FIELD = '包含未知字段';

/**
 * 计算名称比较键：先做 Unicode NFKC 规范化，再做不依赖地区的小写转换。
 * 只返回比较键，不裁剪空白、不校验空值或控制字符；显示写法由 normalizeDisplayName 处理。
 */
export function normalizeName(name: string): string {
  return name.normalize('NFKC').toLowerCase();
}

/**
 * 规范化显示名：去掉首尾空白，拒绝空值与任何控制字符，返回裁剪后的显示写法。
 * 不改变 Unicode 规范形式，保留用户输入的显示写法。
 */
export function normalizeDisplayName(raw: string): string {
  if (typeof raw !== 'string') {
    throw new MetadataValidationError([{ path: '$', message: MESSAGE_REQUIRED_STRING }]);
  }
  const issues: MetadataIssue[] = [];
  const displayName = readDisplayNameAt(raw, '$', '名称', issues);
  if (displayName === undefined) {
    throw new MetadataValidationError(issues);
  }
  return displayName;
}

/**
 * 校验文本字段：必须包含非空白内容且不含控制字符，返回原字符串、
 * 不裁剪首尾空白（用于页面标题等保留原始内容的文本）。
 */
function readNonBlankTextAt(
  raw: string,
  path: string,
  label: string,
  issues: MetadataIssue[],
): string | undefined {
  if (raw.trim().length === 0) {
    issues.push({ path, message: `${label}不能为空` });
    return undefined;
  }
  if (CONTROL_CHARACTER_PATTERN.test(raw)) {
    issues.push({ path, message: `${label}不能包含控制字符` });
    return undefined;
  }
  return raw;
}

/** 判断是否为非数组的普通对象。 */
function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 判断对象自身是否定义了某个字段，避免把原型链上的属性当作输入。 */
function hasOwn(obj: PlainObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** 把 JSON 结构中的未知字段逐条登记为问题。 */
function collectUnknownFields(
  obj: PlainObject,
  allowedKeys: ReadonlySet<string>,
  basePath: string,
  issues: MetadataIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      issues.push({ path: `${basePath}.${key}`, message: MESSAGE_UNKNOWN_FIELD });
    }
  }
}

/**
 * 校验并裁剪显示名：字符串去首尾空白后必须非空且不含控制字符。
 * 失败时登记问题并返回 undefined，供对象校验继续收集其余问题。
 */
function readDisplayNameAt(
  raw: string,
  path: string,
  label: string,
  issues: MetadataIssue[],
): string | undefined {
  const displayName = raw.trim();
  if (displayName.length === 0) {
    issues.push({ path, message: `${label}去首尾空白后不能为空` });
    return undefined;
  }
  if (CONTROL_CHARACTER_PATTERN.test(displayName)) {
    issues.push({ path, message: `${label}不能包含控制字符` });
    return undefined;
  }
  return displayName;
}

/** 读取必填字符串字段，缺失或类型不符时登记问题。 */
function readRequiredString(
  obj: PlainObject,
  key: string,
  basePath: string,
  issues: MetadataIssue[],
): string | undefined {
  const path = `${basePath}.${key}`;
  if (!hasOwn(obj, key)) {
    issues.push({ path, message: MESSAGE_MISSING_FIELD });
    return undefined;
  }
  const raw = obj[key];
  if (typeof raw !== 'string') {
    issues.push({ path, message: MESSAGE_REQUIRED_STRING });
    return undefined;
  }
  return raw;
}

/** 读取并校验 UUID 字段，合法时返回统一小写的形式。 */
function readUuidField(
  obj: PlainObject,
  key: string,
  basePath: string,
  issues: MetadataIssue[],
): string | undefined {
  const raw = readRequiredString(obj, key, basePath, issues);
  if (raw === undefined) {
    return undefined;
  }
  if (!UUID_PATTERN.test(raw)) {
    issues.push({ path: `${basePath}.${key}`, message: '必须为 UUID 字符串' });
    return undefined;
  }
  return raw.toLowerCase();
}

/** 校验单值 UUID 字符串，返回小写形式或 undefined。 */
function readUuidValue(raw: string, path: string, issues: MetadataIssue[]): string | undefined {
  if (!UUID_PATTERN.test(raw)) {
    issues.push({ path, message: '必须为 UUID 字符串' });
    return undefined;
  }
  return raw.toLowerCase();
}

/** 读取必填正整数字段，缺失、类型不符、非整数或不大于零时登记问题。 */
function readPositiveIntegerField(
  obj: PlainObject,
  key: string,
  basePath: string,
  issues: MetadataIssue[],
): number | undefined {
  const path = `${basePath}.${key}`;
  if (!hasOwn(obj, key)) {
    issues.push({ path, message: MESSAGE_MISSING_FIELD });
    return undefined;
  }
  const raw = obj[key];
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    issues.push({ path, message: '必须为正整数' });
    return undefined;
  }
  return raw;
}

/** 读取格式代次，只接受当前支持的代次。 */
function readFormatVersionField(
  obj: PlainObject,
  basePath: string,
  issues: MetadataIssue[],
): number | undefined {
  const raw = readPositiveIntegerField(obj, FIELD_FORMAT_VERSION, basePath, issues);
  if (raw === undefined) {
    return undefined;
  }
  if (raw !== METADATA_FORMAT_VERSION) {
    issues.push({
      path: `${basePath}.${FIELD_FORMAT_VERSION}`,
      message: `不支持的格式代次，仅支持 ${METADATA_FORMAT_VERSION}`,
    });
    return undefined;
  }
  return raw;
}

/**
 * 校验并规范化 UTC 日期时间字符串：只接受 `YYYY-MM-DDTHH:mm:ss[.sss]Z`。
 * 逐项回读年月日时分秒以拒绝会进位的非法日期，例如 2 月 30 日或 24 时。
 */
function readUtcDateTimeField(
  obj: PlainObject,
  key: string,
  basePath: string,
  issues: MetadataIssue[],
): string | undefined {
  const raw = readRequiredString(obj, key, basePath, issues);
  if (raw === undefined) {
    return undefined;
  }
  const path = `${basePath}.${key}`;
  const match = UTC_DATETIME_PATTERN.exec(raw);
  if (match === null) {
    issues.push({ path, message: '必须为带 Z 的 ISO 8601 UTC 日期时间' });
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fractionText = match[7];
  const milliseconds = fractionText === undefined ? 0 : Number(fractionText.padEnd(MILLISECOND_DIGITS, '0'));

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, milliseconds);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    issues.push({ path, message: '不是有效的 UTC 日期时间' });
    return undefined;
  }
  return date.toISOString();
}

/** 校验相对路径语法：禁止绝对路径、上跳、空段、反斜杠、冒号与控制字符。 */
function readRelativePathValue(
  raw: string,
  path: string,
  issues: MetadataIssue[],
): string | undefined {
  if (raw.length === 0) {
    issues.push({ path, message: '相对路径不能为空' });
    return undefined;
  }
  if (CONTROL_CHARACTER_PATTERN.test(raw)) {
    issues.push({ path, message: '相对路径不能包含控制字符' });
    return undefined;
  }
  if (raw.startsWith('/') || raw.endsWith('/')) {
    issues.push({ path, message: '相对路径不能以斜杠开头或结尾' });
    return undefined;
  }
  if (raw.includes('\\')) {
    issues.push({ path, message: '相对路径不能包含反斜杠或设备路径' });
    return undefined;
  }
  if (raw.includes(':')) {
    issues.push({ path, message: '相对路径不能包含冒号' });
    return undefined;
  }
  const segments = raw.split('/');
  if (segments.some((segment) => segment.length === 0)) {
    issues.push({ path, message: '相对路径不能包含空段' });
    return undefined;
  }
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    issues.push({ path, message: '相对路径不能包含 . 或 .. 段' });
    return undefined;
  }
  return raw;
}

/** 文件标签按名称比较键去重，保留首次出现的显示写法及顺序。 */
function readFileTags(value: unknown, basePath: string, issues: MetadataIssue[]): string[] | undefined {
  if (!Array.isArray(value)) {
    issues.push({ path: basePath, message: MESSAGE_REQUIRED_ARRAY });
    return undefined;
  }
  const tags: string[] = [];
  const seen = new Set<string>();
  const before = issues.length;
  for (const [index, item] of value.entries()) {
    const itemPath = `${basePath}[${index}]`;
    if (typeof item !== 'string') {
      issues.push({ path: itemPath, message: MESSAGE_REQUIRED_STRING });
      continue;
    }
    const name = readDisplayNameAt(item, itemPath, '标签名', issues);
    if (name === undefined) continue;
    const key = normalizeName(name);
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(name);
  }
  return issues.length === before ? tags : undefined;
}

/** 供领域操作复用逐文件标签的规范化规则，不修改入参。 */
export function normalizeFileTags(tags: readonly string[]): string[] {
  const issues: MetadataIssue[] = [];
  const result = readFileTags(tags, `$.${FIELD_TAGS}`, issues);
  if (result === undefined) throw new MetadataValidationError(issues);
  return result;
}

/** 读取并校验单个六位十六进制颜色字段。 */
function readHexColorField(
  obj: PlainObject,
  key: string,
  basePath: string,
  issues: MetadataIssue[],
): string | undefined {
  const raw = readRequiredString(obj, key, basePath, issues);
  if (raw === undefined) {
    return undefined;
  }
  if (!HEX_COLOR_PATTERN.test(raw)) {
    issues.push({ path: `${basePath}.${key}`, message: '必须为六位 #HEX 颜色值' });
    return undefined;
  }
  return raw;
}

/** 校验浅色或深色配色对象，返回规范化结果。 */
function validateColorPairAt(
  value: unknown,
  basePath: string,
  issues: MetadataIssue[],
): { bg: string; fg: string } | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path: basePath, message: MESSAGE_VALUE_OBJECT });
    return undefined;
  }
  const startIssueCount = issues.length;
  collectUnknownFields(value, COLOR_PAIR_KEYS, basePath, issues);
  const bg = readHexColorField(value, FIELD_BG, basePath, issues);
  const fg = readHexColorField(value, FIELD_FG, basePath, issues);
  if (bg === undefined || fg === undefined || issues.length !== startIssueCount) {
    return undefined;
  }
  return { bg, fg };
}

/** 校验标签颜色对象，返回规范化结果；结构或颜色写法不合法时登记问题并返回 undefined。 */
function validateTagColorAt(
  value: unknown,
  basePath: string,
  issues: MetadataIssue[],
): TagColor | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path: basePath, message: MESSAGE_VALUE_OBJECT });
    return undefined;
  }
  const startIssueCount = issues.length;
  collectUnknownFields(value, COLOR_KEYS, basePath, issues);
  const base = readHexColorField(value, FIELD_BASE, basePath, issues);
  const light = hasOwn(value, FIELD_LIGHT)
    ? validateColorPairAt(value[FIELD_LIGHT], `${basePath}.${FIELD_LIGHT}`, issues)
    : (issues.push({ path: `${basePath}.${FIELD_LIGHT}`, message: MESSAGE_MISSING_FIELD }), undefined);
  const dark = hasOwn(value, FIELD_DARK)
    ? validateColorPairAt(value[FIELD_DARK], `${basePath}.${FIELD_DARK}`, issues)
    : (issues.push({ path: `${basePath}.${FIELD_DARK}`, message: MESSAGE_MISSING_FIELD }), undefined);
  if (base === undefined || light === undefined || dark === undefined || issues.length !== startIssueCount) {
    return undefined;
  }
  return { base, light, dark };
}

/** 解析并规范化标签颜色，不修改入参；不合法时抛出 MetadataValidationError。 */
export function parseTagColor(value: unknown): TagColor {
  const issues: MetadataIssue[] = [];
  const color = validateTagColorAt(value, '$', issues);
  if (color === undefined) {
    throw new MetadataValidationError(issues);
  }
  return color;
}

/**
 * 校验标签数组，检查标识唯一与名称唯一；标签数组保持原有顺序。
 * 兼容读取旧清单的 `retired` 字段：布尔值以外的取值判为结构错误，读取时丢弃已停用项。
 */
function validateTagsAt(value: unknown, basePath: string, issues: MetadataIssue[]): Tag[] | undefined {
  if (!Array.isArray(value)) {
    issues.push({ path: basePath, message: MESSAGE_REQUIRED_ARRAY });
    return undefined;
  }
  const startIssueCount = issues.length;
  const tags: Tag[] = [];
  const seenIds = new Set<string>();
  const nameKeys = new Set<string>();
  value.forEach((item, index) => {
    const itemPath = `${basePath}[${index}]`;
    if (!isPlainObject(item)) {
      issues.push({ path: itemPath, message: MESSAGE_VALUE_OBJECT });
      return;
    }
    const beforeItem = issues.length;
    collectUnknownFields(item, TAG_KEYS, itemPath, issues);
    const id = readUuidField(item, FIELD_ID, itemPath, issues);
    if (id !== undefined) {
      if (seenIds.has(id)) {
        issues.push({ path: `${itemPath}.${FIELD_ID}`, message: '标签标识重复' });
      } else {
        seenIds.add(id);
      }
    }
    const rawName = readRequiredString(item, FIELD_NAME, itemPath, issues);
    const name =
      rawName === undefined
        ? undefined
        : readDisplayNameAt(rawName, `${itemPath}.${FIELD_NAME}`, '标签名', issues);
    let retired = false;
    if (hasOwn(item, FIELD_RETIRED)) {
      const rawRetired = item[FIELD_RETIRED];
      if (typeof rawRetired !== 'boolean') {
        issues.push({ path: `${itemPath}.${FIELD_RETIRED}`, message: MESSAGE_REQUIRED_BOOLEAN });
      } else {
        retired = rawRetired;
      }
    }
    let color: TagColor | undefined;
    if (hasOwn(item, FIELD_COLOR)) {
      color = validateTagColorAt(item[FIELD_COLOR], `${itemPath}.${FIELD_COLOR}`, issues);
    }
    if (name !== undefined && !retired) {
      const nameKey = normalizeName(name);
      if (nameKeys.has(nameKey)) {
        issues.push({ path: `${itemPath}.${FIELD_NAME}`, message: '标签名称在项目内重复' });
      } else {
        nameKeys.add(nameKey);
      }
    }
    if (issues.length === beforeItem && id !== undefined && name !== undefined && !retired) {
      const tag: Tag = { id, name };
      if (color !== undefined) {
        tag.color = color;
      }
      tags.push(tag);
    }
  });
  if (issues.length !== startIssueCount) {
    return undefined;
  }
  return tags;
}

/** 校验快捷组数组，检查组标识唯一、组名唯一及组内标签引用。 */
function validateGroupsAt(
  value: unknown,
  basePath: string,
  tags: readonly Tag[],
  issues: MetadataIssue[],
): TagGroup[] | undefined {
  if (!Array.isArray(value)) {
    issues.push({ path: basePath, message: MESSAGE_REQUIRED_ARRAY });
    return undefined;
  }
  const startIssueCount = issues.length;
  const groups: TagGroup[] = [];
  const seenIds = new Set<string>();
  const seenNameKeys = new Set<string>();
  const tagById = new Map<string, Tag>();
  for (const tag of tags) {
    tagById.set(tag.id, tag);
  }
  value.forEach((item, index) => {
    const itemPath = `${basePath}[${index}]`;
    if (!isPlainObject(item)) {
      issues.push({ path: itemPath, message: MESSAGE_VALUE_OBJECT });
      return;
    }
    const beforeItem = issues.length;
    collectUnknownFields(item, GROUP_KEYS, itemPath, issues);
    const id = readUuidField(item, FIELD_ID, itemPath, issues);
    if (id !== undefined) {
      if (seenIds.has(id)) {
        issues.push({ path: `${itemPath}.${FIELD_ID}`, message: '快捷组标识重复' });
      } else {
        seenIds.add(id);
      }
    }
    const rawName = readRequiredString(item, FIELD_NAME, itemPath, issues);
    const name =
      rawName === undefined
        ? undefined
        : readDisplayNameAt(rawName, `${itemPath}.${FIELD_NAME}`, '快捷组名', issues);
    if (name !== undefined) {
      const nameKey = normalizeName(name);
      if (seenNameKeys.has(nameKey)) {
        issues.push({ path: `${itemPath}.${FIELD_NAME}`, message: '快捷组名称在项目内重复' });
      } else {
        seenNameKeys.add(nameKey);
      }
    }

    const tagIdsPath = `${itemPath}.${FIELD_TAG_IDS}`;
    let tagIds: string[] | undefined;
    if (!hasOwn(item, FIELD_TAG_IDS)) {
      issues.push({ path: tagIdsPath, message: MESSAGE_MISSING_FIELD });
    } else if (!Array.isArray(item[FIELD_TAG_IDS])) {
      issues.push({ path: tagIdsPath, message: MESSAGE_REQUIRED_ARRAY });
    } else {
      const rawTagIds = item[FIELD_TAG_IDS];
      const seenTagIds = new Set<string>();
      const collected: string[] = [];
      let allValid = true;
      rawTagIds.forEach((rawTagId, tagIndex) => {
        const tagIdPath = `${tagIdsPath}[${tagIndex}]`;
        if (typeof rawTagId !== 'string') {
          issues.push({ path: tagIdPath, message: MESSAGE_REQUIRED_STRING });
          allValid = false;
          return;
        }
        const tagId = readUuidValue(rawTagId, tagIdPath, issues);
        if (tagId === undefined) {
          allValid = false;
          return;
        }
        if (seenTagIds.has(tagId)) {
          issues.push({ path: tagIdPath, message: '组内标签标识重复' });
          allValid = false;
          return;
        }
        seenTagIds.add(tagId);
        const referenced = tagById.get(tagId);
        if (referenced === undefined) {
          issues.push({ path: tagIdPath, message: '引用了清单中不存在的标签' });
          allValid = false;
          return;
        }
        collected.push(tagId);
      });
      if (allValid) {
        tagIds = collected;
      }
    }

    if (issues.length === beforeItem && id !== undefined && name !== undefined && tagIds !== undefined) {
      // 组内顺序是展示顺序，保持输入顺序，不排序。
      groups.push({ id, name, tagIds });
    }
  });
  if (issues.length !== startIssueCount) {
    return undefined;
  }
  return groups;
}

/**
 * 校验清单结构并返回规范化结果；结构不合法或有业务约束冲突时返回 undefined，
 * 全部问题收集进 `issues`。顶层与嵌套路径分别以 `basePath` 为根。
 */
function validateManifestAt(value: unknown, basePath: string, issues: MetadataIssue[]): ProjectManifest | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path: basePath, message: '项目清单必须为对象' });
    return undefined;
  }
  const startIssueCount = issues.length;
  collectUnknownFields(value, MANIFEST_KEYS, basePath, issues);
  const formatVersion = readFormatVersionField(value, basePath, issues);
  const projectId = readUuidField(value, FIELD_PROJECT_ID, basePath, issues);
  const revision = readPositiveIntegerField(value, FIELD_REVISION, basePath, issues);
  const createdAt = readUtcDateTimeField(value, FIELD_CREATED_AT, basePath, issues);
  const updatedAt = readUtcDateTimeField(value, FIELD_UPDATED_AT, basePath, issues);
  const rawName = readRequiredString(value, FIELD_NAME, basePath, issues);
  const name =
    rawName === undefined
      ? undefined
      : readDisplayNameAt(rawName, `${basePath}.${FIELD_NAME}`, '项目名', issues);
  const tags = hasOwn(value, FIELD_TAGS)
    ? validateTagsAt(value[FIELD_TAGS], `${basePath}.${FIELD_TAGS}`, issues)
    : (issues.push({ path: `${basePath}.${FIELD_TAGS}`, message: MESSAGE_MISSING_FIELD }), undefined);
  const groups =
    tags === undefined
      ? undefined
      : hasOwn(value, FIELD_GROUPS)
        ? validateGroupsAt(value[FIELD_GROUPS], `${basePath}.${FIELD_GROUPS}`, tags, issues)
        : (issues.push({ path: `${basePath}.${FIELD_GROUPS}`, message: MESSAGE_MISSING_FIELD }), undefined);
  if (
    formatVersion === undefined ||
    projectId === undefined ||
    revision === undefined ||
    createdAt === undefined ||
    updatedAt === undefined ||
    name === undefined ||
    tags === undefined ||
    groups === undefined
  ) {
    return undefined;
  }
  if (issues.length !== startIssueCount) {
    return undefined;
  }

  return { formatVersion, projectId, revision, createdAt, updatedAt, name, tags, groups };
}

/** 校验观察值对象，返回规范化结果。 */
function validateObservationAt(value: unknown, basePath: string, issues: MetadataIssue[]): FileObservation | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path: basePath, message: MESSAGE_VALUE_OBJECT });
    return undefined;
  }
  const startIssueCount = issues.length;
  collectUnknownFields(value, OBSERVATION_KEYS, basePath, issues);
  const rawSize = readRequiredString(value, FIELD_SIZE_BYTES, basePath, issues);
  let sizeBytes: string | undefined;
  if (rawSize !== undefined) {
    if (!NON_NEGATIVE_DECIMAL_PATTERN.test(rawSize)) {
      issues.push({
        path: `${basePath}.${FIELD_SIZE_BYTES}`,
        message: '必须为非负十进制整数字符串',
      });
    } else {
      sizeBytes = rawSize;
    }
  }
  const modifiedAt = readUtcDateTimeField(value, FIELD_MODIFIED_AT, basePath, issues);
  let sha256: string | undefined;
  if (hasOwn(value, FIELD_SHA256)) {
    const rawSha = readRequiredString(value, FIELD_SHA256, basePath, issues);
    if (rawSha !== undefined) {
      if (!SHA256_PATTERN.test(rawSha)) {
        issues.push({
          path: `${basePath}.${FIELD_SHA256}`,
          message: '必须为 64 位小写十六进制 SHA-256 摘要',
        });
      } else {
        sha256 = rawSha;
      }
    }
  }
  if (sizeBytes === undefined || modifiedAt === undefined || issues.length !== startIssueCount) {
    return undefined;
  }
  const observation: FileObservation = { sizeBytes, modifiedAt };
  if (sha256 !== undefined) {
    observation.sha256 = sha256;
  }
  return observation;
}

/** 校验网页采集来源对象，返回规范化结果；`url` 拒绝凭据、非 HTTP(S) 与空白。 */
function validateSourceAt(value: unknown, basePath: string, issues: MetadataIssue[]): FileSource | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path: basePath, message: MESSAGE_VALUE_OBJECT });
    return undefined;
  }
  const startIssueCount = issues.length;
  collectUnknownFields(value, SOURCE_KEYS, basePath, issues);
  const rawCaptureId = readRequiredString(value, FIELD_CAPTURE_ID, basePath, issues);
  const captureId =
    rawCaptureId === undefined
      ? undefined
      : readDisplayNameAt(rawCaptureId, `${basePath}.${FIELD_CAPTURE_ID}`, '采集标识', issues);
  const rawTitle = readRequiredString(value, FIELD_TITLE, basePath, issues);
  const title =
    rawTitle === undefined
      ? undefined
      : readNonBlankTextAt(rawTitle, `${basePath}.${FIELD_TITLE}`, '页面标题', issues);
  const rawUrl = readRequiredString(value, FIELD_URL, basePath, issues);
  let url: string | undefined;
  if (rawUrl !== undefined) {
    url = validateUrlValue(rawUrl, `${basePath}.${FIELD_URL}`, issues);
  }
  const capturedAt = readUtcDateTimeField(value, FIELD_CAPTURED_AT, basePath, issues);
  if (
    captureId === undefined ||
    title === undefined ||
    url === undefined ||
    capturedAt === undefined ||
    issues.length !== startIssueCount
  ) {
    return undefined;
  }
  return { captureId, title, url, capturedAt };
}

/**
 * 校验采集来源地址：只接受带显式协议头的 HTTP(S) URL，拒绝凭据、空白、控制字符与相对地址。
 * 校验通过后保留原字符串，不改写主机或路径写法。
 */
function validateUrlValue(raw: string, path: string, issues: MetadataIssue[]): string | undefined {
  if (!HTTP_URL_PREFIX_PATTERN.test(raw)) {
    issues.push({ path, message: '必须为 HTTP(S) 地址' });
    return undefined;
  }
  if (URL_FORBIDDEN_CHARACTER_PATTERN.test(raw)) {
    issues.push({ path, message: '地址不能包含空白或控制字符' });
    return undefined;
  }
  if (URL_AUTHORITY_USERINFO_PATTERN.test(raw)) {
    issues.push({ path, message: '地址不能包含用户名或密码等凭据' });
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    issues.push({ path, message: '不是有效的 HTTP(S) 地址' });
    return undefined;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname.length === 0) {
    issues.push({ path, message: '必须为带主机名的 HTTP(S) 地址' });
    return undefined;
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    issues.push({ path, message: '地址不能包含用户名或密码等凭据' });
    return undefined;
  }
  return raw;
}

/** 校验逐文件文档结构并返回规范化结果，标签直接来自文件。 */
function validateFileAt(value: unknown, basePath: string, issues: MetadataIssue[]): FileMetadata | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path: basePath, message: '逐文件元数据必须为对象' });
    return undefined;
  }
  const startIssueCount = issues.length;
  collectUnknownFields(value, FILE_METADATA_KEYS, basePath, issues);
  const formatVersion = readFormatVersionField(value, basePath, issues);
  const projectId = readUuidField(value, FIELD_PROJECT_ID, basePath, issues);
  const revision = readPositiveIntegerField(value, FIELD_REVISION, basePath, issues);
  const createdAt = readUtcDateTimeField(value, FIELD_CREATED_AT, basePath, issues);
  const updatedAt = readUtcDateTimeField(value, FIELD_UPDATED_AT, basePath, issues);
  const fileId = readUuidField(value, FIELD_FILE_ID, basePath, issues);
  const rawRelativePath = readRequiredString(value, FIELD_RELATIVE_PATH, basePath, issues);
  const relativePath =
    rawRelativePath === undefined
      ? undefined
      : readRelativePathValue(rawRelativePath, `${basePath}.${FIELD_RELATIVE_PATH}`, issues);

  const tagsPath = `${basePath}.${FIELD_TAGS}`;
  let tags: string[] | undefined;
  if (!hasOwn(value, FIELD_TAGS)) {
    issues.push({ path: tagsPath, message: MESSAGE_MISSING_FIELD });
  } else {
    tags = readFileTags(value[FIELD_TAGS], tagsPath, issues);
  }

  let observation: FileObservation | undefined;
  if (hasOwn(value, FIELD_OBSERVATION)) {
    observation = validateObservationAt(value[FIELD_OBSERVATION], `${basePath}.${FIELD_OBSERVATION}`, issues);
  }
  let source: FileSource | undefined;
  if (hasOwn(value, FIELD_SOURCE)) {
    source = validateSourceAt(value[FIELD_SOURCE], `${basePath}.${FIELD_SOURCE}`, issues);
  }
  let note: string | undefined;
  if (hasOwn(value, FIELD_NOTE)) {
    const rawNote = readRequiredString(value, FIELD_NOTE, basePath, issues);
    if (rawNote !== undefined) {
      const trimmedNote = rawNote.trim();
      if (trimmedNote.length === 0) {
        issues.push({ path: `${basePath}.${FIELD_NOTE}`, message: '备注去首尾空白后不能为空' });
      } else if (NOTE_FORBIDDEN_CONTROL_PATTERN.test(trimmedNote)) {
        issues.push({ path: `${basePath}.${FIELD_NOTE}`, message: '备注不能包含控制字符' });
      } else {
        note = trimmedNote;
      }
    }
  }

  if (
    formatVersion === undefined ||
    projectId === undefined ||
    revision === undefined ||
    createdAt === undefined ||
    updatedAt === undefined ||
    fileId === undefined ||
    relativePath === undefined ||
    tags === undefined
  ) {
    return undefined;
  }
  if (issues.length !== startIssueCount) {
    return undefined;
  }
  if (hasOwn(value, FIELD_OBSERVATION) && observation === undefined) {
    return undefined;
  }
  if (hasOwn(value, FIELD_SOURCE) && source === undefined) {
    return undefined;
  }
  if (hasOwn(value, FIELD_NOTE) && note === undefined) {
    return undefined;
  }

  const file: FileMetadata = {
    formatVersion,
    projectId,
    revision,
    createdAt,
    updatedAt,
    fileId,
    relativePath,
    tags,
  };
  if (note !== undefined) {
    file.note = note;
  }
  if (observation !== undefined) {
    file.observation = observation;
  }
  if (source !== undefined) {
    file.source = source;
  }
  return file;
}

/** 校验清单结构，返回全部问题；空数组表示通过。不修改入参。 */
export function validateProjectManifest(value: unknown): MetadataIssue[] {
  const issues: MetadataIssue[] = [];
  validateManifestAt(value, '$', issues);
  return issues;
}

/** 解析并规范化清单，不合法时抛出 MetadataValidationError。不修改入参。 */
export function parseProjectManifest(value: unknown): ProjectManifest {
  const issues: MetadataIssue[] = [];
  const manifest = validateManifestAt(value, '$', issues);
  if (manifest === undefined) {
    throw new MetadataValidationError(issues);
  }
  return manifest;
}

/** 把清单校验并规范化为可读缩进 JSON 文本，末尾带换行；不合法时抛出 MetadataValidationError。 */
export function serializeProjectManifest(manifest: ProjectManifest): string {
  return serializeJsonValue(parseProjectManifest(manifest));
}

/** 从 JSON 文本解析清单；JSON 语法错误或结构与约束不合法时抛出 MetadataValidationError。 */
export function deserializeProjectManifest(text: string): ProjectManifest {
  return parseProjectManifest(parseJsonText(text));
}

/** 校验逐文件文档结构，返回全部问题；空数组表示通过。不核对清单引用。不修改入参。 */
export function validateFileMetadata(value: unknown): MetadataIssue[] {
  const issues: MetadataIssue[] = [];
  validateFileAt(value, '$', issues);
  return issues;
}

/** 解析并规范化逐文件文档，不合法时抛出 MetadataValidationError。不修改入参。 */
export function parseFileMetadata(value: unknown): FileMetadata {
  const issues: MetadataIssue[] = [];
  const file = validateFileAt(value, '$', issues);
  if (file === undefined) {
    throw new MetadataValidationError(issues);
  }
  return file;
}

/** 把逐文件文档校验并规范化为可读缩进 JSON 文本，末尾带换行；不合法时抛出 MetadataValidationError。 */
export function serializeFileMetadata(file: FileMetadata): string {
  return serializeJsonValue(parseFileMetadata(file));
}

/** 从 JSON 文本解析逐文件文档；JSON 语法错误或结构与约束不合法时抛出 MetadataValidationError。 */
export function deserializeFileMetadata(text: string): FileMetadata {
  return parseFileMetadata(parseJsonText(text));
}

/**
 * 文件与清单只核对项目归属；预设的新增、改名或删除都不改变文件标签。
 * 入参应为已解析的规范结果；本函数只做跨对象引用核对，不重复做结构校验。
 */
export function validateFileReferences(file: FileMetadata, manifest: ProjectManifest): MetadataIssue[] {
  return collectReferenceIssues(file, manifest, '$');
}

/** 按给定基路径收集单份文档对清单的引用问题。 */
function collectReferenceIssues(
  file: FileMetadata,
  manifest: ProjectManifest,
  basePath: string,
): MetadataIssue[] {
  const issues: MetadataIssue[] = [];
  if (file.projectId !== manifest.projectId) {
    issues.push({ path: `${basePath}.${FIELD_PROJECT_ID}`, message: '与清单的项目标识不一致' });
  }
  return issues;
}

/**
 * 校验一组逐文件文档与清单的整体一致性：结构、项目归属、
 * 文件标识与相对路径在项目内唯一、非空采集标识唯一。
 * 路径只做精确字符串去重，大小写与 Unicode 规范化比较由调用方按绑定卷规则处理。
 * 顶层问题路径分别以 `$.manifest` 与 `$.files[i]` 开头。不修改入参。
 */
export function validateFileSet(
  manifest: ProjectManifest,
  files: readonly FileMetadata[],
): MetadataIssue[] {
  const issues: MetadataIssue[] = [];
  const canonicalManifest = validateManifestAt(manifest, '$.manifest', issues);
  if (!Array.isArray(files)) {
    issues.push({ path: '$.files', message: MESSAGE_REQUIRED_ARRAY });
    return issues;
  }

  const canonicalFiles: Array<FileMetadata | undefined> = files.map((file, index) =>
    validateFileAt(file, `$.files[${index}]`, issues),
  );
  if (canonicalManifest === undefined) {
    return issues;
  }

  const seenFileIds = new Map<string, number>();
  const seenRelativePaths = new Map<string, number>();
  const seenCaptureIds = new Map<string, number>();

  canonicalFiles.forEach((file, index) => {
    if (file === undefined) {
      return;
    }
    const fileBase = `$.files[${index}]`;
    issues.push(...collectReferenceIssues(file, canonicalManifest, fileBase));

    const previousFileIndex = seenFileIds.get(file.fileId);
    if (previousFileIndex !== undefined) {
      issues.push({
        path: `${fileBase}.${FIELD_FILE_ID}`,
        message: `文件标识与第 ${previousFileIndex} 份文档重复`,
      });
    } else {
      seenFileIds.set(file.fileId, index);
    }

    const previousPathIndex = seenRelativePaths.get(file.relativePath);
    if (previousPathIndex !== undefined) {
      issues.push({
        path: `${fileBase}.${FIELD_RELATIVE_PATH}`,
        message: `相对路径与第 ${previousPathIndex} 份文档重复`,
      });
    } else {
      seenRelativePaths.set(file.relativePath, index);
    }

    const captureId = file.source?.captureId;
    if (captureId !== undefined) {
      const previousCaptureIndex = seenCaptureIds.get(captureId);
      if (previousCaptureIndex !== undefined) {
        issues.push({
          path: `${fileBase}.${FIELD_SOURCE}.${FIELD_CAPTURE_ID}`,
          message: `采集标识与第 ${previousCaptureIndex} 份文档重复`,
        });
      } else {
        seenCaptureIds.set(captureId, index);
      }
    }
  });

  return issues;
}

/**
 * 返回相对路径的父目录：根层文件返回空串，嵌套文件返回最后一个斜杠之前的部分。
 * 路径语法不合法时抛出 MetadataValidationError。
 */
export function getParentDirectory(relativePath: string): string {
  const issues: MetadataIssue[] = [];
  if (readRelativePathValue(relativePath, '$', issues) === undefined) {
    throw new MetadataValidationError(issues);
  }
  const separatorIndex = relativePath.lastIndexOf('/');
  return separatorIndex === -1 ? '' : relativePath.slice(0, separatorIndex);
}

/** 解析 JSON 文本，语法错误统一转换为 MetadataValidationError。 */
function parseJsonText(text: string): unknown {
  if (typeof text !== 'string') {
    throw new MetadataValidationError([{ path: '$', message: MESSAGE_REQUIRED_STRING }]);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new MetadataValidationError([{ path: '$', message: '不是有效的 JSON 文本' }]);
  }
}

/** 把已规范化的值序列化为 2 空格缩进、末尾带换行的 JSON 文本。 */
function serializeJsonValue(value: unknown): string {
  return `${JSON.stringify(value, null, JSON_INDENT)}\n`;
}
