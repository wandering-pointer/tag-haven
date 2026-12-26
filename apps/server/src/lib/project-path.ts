/**
 * 项目根目录内的相对路径校验与根内定位工具。
 *
 * 本模块只做字符串与路径运算，不访问文件系统；链接、重解析点与实际路径核对由存储层完成。
 */

import path from 'node:path';

/** 项目根下固定的配置子目录名。 */
export const PROJECT_CONFIG_DIRECTORY = 'config';

/** 项目根下固定的原件子目录名。 */
export const PROJECT_FILES_DIRECTORY = 'files';

/** 项目根下固定的元数据子目录名。 */
export const PROJECT_DATA_DIRECTORY = 'data';

/** 配置目录下的项目清单文件名。 */
export const PROJECT_MANIFEST_FILE = 'manifest.json';

/** 配置目录下的恢复记录子目录名。 */
export const PROJECT_RECOVERY_DIRECTORY = 'recovery';

/** 兼容旧版项目遗留的普通文件，不再用于判定占用。 */
export const PROJECT_LOCK_FILE = 'project.lock';

/** 每个项目独占的关系投影与 SQLite 运行期间的伴随文件。 */
export const PROJECT_INDEX_FILE = 'index.db';
export const INDEX_FILES = [PROJECT_INDEX_FILE, ...['-journal', '-wal', '-shm'].map(
  (suffix) => PROJECT_INDEX_FILE + suffix,
)];

/** 原子写入在目标目录留下的临时文件前缀。 */
export const PROJECT_TEMP_FILE_PREFIX = '.tag-haven-tmp-';

/** 路径错误的类别。 */
export type ProjectPathErrorCode = 'INVALID_PATH' | 'PATH_ESCAPE';

/** 路径语法非法或越出授权根时抛出。 */
export class ProjectPathError extends Error {
  /** 错误类别，便于存储层映射。 */
  readonly code: ProjectPathErrorCode;

  constructor(code: ProjectPathErrorCode, message: string) {
    super(message);
    this.name = 'ProjectPathError';
    this.code = code;
  }
}

/** 控制字符（Cc 类别），路径中一律拒绝。 */
const CONTROL_CHARACTER_PATTERN = /\p{Cc}/u;

/** Windows 设备保留名；为避免跨平台迁移后不可用，所有平台统一拒绝。 */
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** 原子写入临时文件名：前缀 + UUID 文本 + .json。 */
const TEMP_FILE_NAME_PATTERN = /^\.tag-haven-tmp-[0-9a-fA-F-]+\.json$/;

/**
 * 校验单个路径段：拒绝空段、`.`、`..`、分隔符、冒号、控制字符与设备保留名。
 * 返回原路径段，不改写大小写或 Unicode 形式。
 */
export function validatePathSegment(segment: string): string {
  if (typeof segment !== 'string' || segment.length === 0) {
    throw new ProjectPathError('INVALID_PATH', '路径段不能为空');
  }
  if (segment === '.' || segment === '..') {
    throw new ProjectPathError('INVALID_PATH', '路径不能包含 . 或 .. 段');
  }
  if (CONTROL_CHARACTER_PATTERN.test(segment)) {
    throw new ProjectPathError('INVALID_PATH', '路径不能包含控制字符');
  }
  if (segment.includes('/') || segment.includes('\\') || segment.includes(':')) {
    throw new ProjectPathError('INVALID_PATH', '路径段不能包含分隔符或冒号');
  }
  if (WINDOWS_RESERVED_NAME_PATTERN.test(segment)) {
    throw new ProjectPathError('INVALID_PATH', '路径不能使用设备保留名');
  }
  return segment;
}

/**
 * 校验以 `/` 分段的相对路径：非空、无首尾斜杠、无空段、无 `.`/`..`、无反斜杠、无冒号与设备路径。
 * 返回原字符串，不改变显示写法。
 */
export function validateRelativePath(relativePath: string): string {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    throw new ProjectPathError('INVALID_PATH', '相对路径不能为空');
  }
  if (CONTROL_CHARACTER_PATTERN.test(relativePath)) {
    throw new ProjectPathError('INVALID_PATH', '路径不能包含控制字符');
  }
  if (relativePath.startsWith('/') || relativePath.endsWith('/')) {
    throw new ProjectPathError('INVALID_PATH', '相对路径不能以斜杠开头或结尾');
  }
  if (relativePath.includes('\\')) {
    throw new ProjectPathError('INVALID_PATH', '相对路径不能包含反斜杠或设备路径');
  }
  if (relativePath.includes(':')) {
    throw new ProjectPathError('INVALID_PATH', '相对路径不能包含冒号或盘符');
  }
  for (const segment of relativePath.split('/')) {
    validatePathSegment(segment);
  }
  return relativePath;
}

/** 判断文件名是否为存储层原子写入产生的临时文件。 */
export function isTempFileName(fileName: string): boolean {
  return TEMP_FILE_NAME_PATTERN.test(fileName);
}

/**
 * 生成用于路径包含判断的可比较形式：Windows 下去除 `\\?\` 长路径前缀并忽略大小写，
 * 其他平台保持原样。仅用于比较，不用于文件系统访问。
 */
export function normalizeComparablePath(value: string): string {
  if (process.platform !== 'win32') {
    return value;
  }
  const withoutLongPrefix = value.startsWith('\\\\?\\') ? value.slice('\\\\?\\'.length) : value;
  return withoutLongPrefix.toLowerCase();
}

/** 判断 candidate 是否严格位于 root 之内（不包含 root 自身）；两个参数均按绝对路径处理。 */
export function isPathContained(root: string, candidate: string): boolean {
  const resolvedRoot = normalizeComparablePath(path.resolve(root));
  const resolvedCandidate = normalizeComparablePath(path.resolve(candidate));
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * 把相对路径解析到授权根内并确认不越界：拒绝绝对路径、上跳、空段、冒号与设备路径。
 * 返回基于 root 的绝对路径；不做文件系统访问。
 */
export function resolveContainedPath(root: string, relativePath: string): string {
  const validRelativePath = validateRelativePath(relativePath);
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, ...validRelativePath.split('/'));
  const relative = path.relative(normalizeComparablePath(resolvedRoot), normalizeComparablePath(resolved));
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ProjectPathError('PATH_ESCAPE', '路径越出授权根');
  }
  return resolved;
}

/** 返回相对路径的父目录；根层路径返回空串。 */
export function getRelativeParentDirectory(relativePath: string): string {
  const validRelativePath = validateRelativePath(relativePath);
  const separatorIndex = validRelativePath.lastIndexOf('/');
  return separatorIndex === -1 ? '' : validRelativePath.slice(0, separatorIndex);
}

/** 拼接父级相对路径与子项名，父级为空串时直接返回子项名。 */
export function joinRelativePath(parentDirectory: string, childName: string): string {
  validatePathSegment(childName);
  if (parentDirectory === '') {
    return childName;
  }
  return `${validateRelativePath(parentDirectory)}/${childName}`;
}
