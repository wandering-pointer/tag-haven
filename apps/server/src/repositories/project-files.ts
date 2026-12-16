/**
 * 项目目录读写：固定 config/files/data 布局、单写者排他、元数据原子写入与多目标恢复。
 *
 * 安全边界：
 * - 只接受服务端显式配置的绝对根路径，根下只允许 config、files、data 三个固定子目录。
 * - 任何受管路径逐段核对，拒绝链接、重解析点与越界路径；访问前核对实际目标仍在根内。
 * - 根、配置、数据与原件目录里的未知内容一律拒绝；损坏或冲突现场保留原文，不自动覆盖。
 * - 所有返回的路径均为相对项目根的写法，错误消息不包含绝对路径。
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  METADATA_FORMAT_VERSION,
  MetadataValidationError,
  deserializeFileMetadata,
  deserializeProjectManifest,
  parseFileMetadata,
  parseProjectManifest,
  serializeFileMetadata,
  serializeProjectManifest,
  validateFileReferences,
  validateFileSet,
  type FileMetadata,
  type ProjectManifest,
  type Tag,
  type TagGroup,
} from '../lib/metadata.js';
import {
  PROJECT_CONFIG_DIRECTORY,
  PROJECT_DATA_DIRECTORY,
  PROJECT_FILES_DIRECTORY,
  PROJECT_LOCK_FILE,
  PROJECT_MANIFEST_FILE,
  PROJECT_RECOVERY_DIRECTORY,
  PROJECT_TEMP_FILE_PREFIX,
  ProjectPathError,
  getRelativeParentDirectory,
  isTempFileName,
  normalizeComparablePath,
  validateRelativePath,
} from '../lib/project-path.js';

/** 项目清单在项目根内的固定相对位置。 */
const MANIFEST_RELATIVE_PATH = `${PROJECT_CONFIG_DIRECTORY}/${PROJECT_MANIFEST_FILE}`;

/** 配置目录相对项目根的前缀。 */
const CONFIG_PREFIX = PROJECT_CONFIG_DIRECTORY;

/** 数据目录相对项目根的前缀。 */
const DATA_PREFIX = `${PROJECT_DATA_DIRECTORY}/`;

/** 恢复记录目录相对项目根的位置。 */
const RECOVERY_RELATIVE_DIRECTORY = `${PROJECT_CONFIG_DIRECTORY}/${PROJECT_RECOVERY_DIRECTORY}`;

/** 恢复记录格式代次，与元数据格式代次独立管理。 */
const RECOVERY_RECORD_FORMAT_VERSION = 1;

/** 小写 UUID 文本（规范形式）。 */
const LOWER_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 小写 UUID 加 `.json` 后缀的文档文件名。 */
const UUID_JSON_FILE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;

/** SHA-256 摘要：64 位小写十六进制。 */
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** 恢复记录里的 UTC 日期时间文本。 */
const RECOVERY_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** JSON 输出缩进空格数。 */
const JSON_INDENT = 2;

/** 错误类别。 */
export type ProjectFilesErrorCode =
  | 'INVALID_ROOT'
  | 'INVALID_LAYOUT'
  | 'INVALID_INPUT'
  | 'INVALID_MANIFEST'
  | 'INVALID_METADATA'
  | 'ALREADY_OPEN'
  | 'LOCKED'
  | 'CLOSED'
  | 'CONFLICT'
  | 'MANIFEST_MISSING'
  | 'RECOVERY_INVALID'
  | 'RECOVERY_CONFLICT'
  | 'RECOVERY_REQUIRED'
  | 'UNKNOWN_CONTENT'
  | 'NOT_FOUND'
  | 'CONFIRMATION_REQUIRED';

/** 项目目录读写中的可预期错误。消息不含绝对路径。 */
export class ProjectFilesError extends Error {
  /** 错误类别，便于调用方区分冲突、未初始化与锁定等情况。 */
  readonly code: ProjectFilesErrorCode;

  constructor(code: ProjectFilesErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProjectFilesError';
    this.code = code;
  }
}

/** 打开项目后的只读快照：清单、逐文件文档与缺失原件对应的文件标识。 */
export interface ProjectSnapshot {
  manifest: ProjectManifest;
  files: FileMetadata[];
  missingIds: string[];
}

/** 原件扫描候选：尚未纳管的原件路径与缺少原件的文件标识，均只列出候选，不自动改动归属。 */
export interface ProjectCandidates {
  newPaths: string[];
  missingIds: string[];
}

/** 一次提交请求：提供完整清单与逐文件文档；文档按文件标识覆盖或新建。 */
export interface ProjectCommitRequest {
  manifest?: ProjectManifest;
  files?: readonly FileMetadata[];
}

/** 提交结果。 */
export interface ProjectCommitResult {
  snapshot: ProjectSnapshot;
}

/** 显式纳管原件的选项；必须给出 `confirm: true` 才会创建文档。 */
export interface AdoptFileOptions {
  confirm: boolean;
  tagIds?: readonly string[];
  now?: Date;
}

/** 外部移动后显式重新绑定文件身份的选项；必须给出 `confirm: true` 才会修改文档。 */
export interface RebindFileOptions {
  /** 调用方看到的文件修订号；与当前文档不一致时拒绝，要求重新加载。 */
  expectedRevision: number;
  /** 显式确认重新绑定。 */
  confirm: boolean;
  /** 新观察值的修改时间来源，缺省取系统时间。 */
  now?: Date;
}

/** 显式初始化空项目的选项。 */
export interface InitializeProjectOptions {
  name: string;
  tags?: readonly Tag[];
  groups?: readonly TagGroup[];
  projectId?: string;
  now?: Date;
}

/** 清单在磁盘上的内容与原始摘要。 */
interface ManifestFileInfo {
  manifest: ProjectManifest;
  digest: string;
}

/** 内存中的一份逐文件文档及其磁盘定位。 */
interface DocRecord {
  file: FileMetadata;
  docRelativePath: string;
  digest: string;
}

/** 恢复记录中的单个目标；`content === null` 表示删除。 */
interface RecoveryTarget {
  relativePath: string;
  oldSha256: string | null;
  newSha256: string | null;
  content: string | null;
}

/** 持久化的多目标提交决定。 */
interface RecoveryRecord {
  formatVersion: number;
  operationId: string;
  projectId: string;
  createdAt: string;
  targets: RecoveryTarget[];
}

/** 普通对象类型，用于在运行时校验 JSON 结构。 */
type PlainObject = Record<string, unknown>;

/** 路径遍历上下文：用于错误消息说明目录归属与前缀。 */
interface TreeLabel {
  label: string;
  prefix: string;
}

/** 计算文本或字节的 SHA-256 小写十六进制摘要。 */
function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** 判断是否为非数组的普通对象。 */
function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 执行 lstat，不存在时返回 null，其他错误原样抛出。 */
async function lstatOrNull(targetPath: string): Promise<import('node:fs').Stats | null> {
  try {
    return await fs.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/** 校验日期选项并返回 UTC ISO 字符串。 */
function readDateOption(now: Date | undefined, fallback: () => Date): string {
  if (now === undefined) {
    return fallback().toISOString();
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new ProjectFilesError('INVALID_INPUT', '时间选项必须为有效日期');
  }
  return now.toISOString();
}

/** 把任意错误归一为 ProjectFilesError，避免内部错误与绝对路径外泄。 */
function normalizeError(error: unknown): ProjectFilesError {
  if (error instanceof ProjectFilesError) {
    return error;
  }
  if (error instanceof MetadataValidationError) {
    const first = error.issues[0];
    const detail = first === undefined ? error.message : `${first.path}：${first.message}`;
    return new ProjectFilesError('INVALID_INPUT', `元数据不合法：${detail}`, { cause: error });
  }
  if (error instanceof ProjectPathError) {
    return new ProjectFilesError('INVALID_INPUT', error.message, { cause: error });
  }
  return new ProjectFilesError('CONFLICT', '项目目录访问失败', { cause: error });
}

/** 校验调用方给出的相对路径，失败时转换为输入错误。 */
function validateInputRelativePath(value: string, label: string): string {
  if (typeof value !== 'string') {
    throw new ProjectFilesError('INVALID_INPUT', `${label}必须为字符串`);
  }
  try {
    return validateRelativePath(value);
  } catch (error) {
    if (error instanceof ProjectPathError) {
      throw new ProjectFilesError('INVALID_INPUT', `${label}不合法：${error.message}`);
    }
    throw error;
  }
}

/** 校验清单输入并返回规范化结果，失败时转换为输入错误。 */
function parseManifestInput(value: unknown, label: string): ProjectManifest {
  try {
    return parseProjectManifest(value);
  } catch (error) {
    if (error instanceof MetadataValidationError) {
      const first = error.issues[0];
      const detail = first === undefined ? error.message : `${first.path}：${first.message}`;
      throw new ProjectFilesError('INVALID_INPUT', `${label}不合法：${detail}`, { cause: error });
    }
    throw error;
  }
}

/** 校验逐文件文档输入并返回规范化结果，失败时转换为输入错误。 */
function parseFileInput(value: unknown, label: string): FileMetadata {
  try {
    return parseFileMetadata(value);
  } catch (error) {
    if (error instanceof MetadataValidationError) {
      const first = error.issues[0];
      const detail = first === undefined ? error.message : `${first.path}：${first.message}`;
      throw new ProjectFilesError('INVALID_INPUT', `${label}不合法：${detail}`, { cause: error });
    }
    throw error;
  }
}

/** 计算逐文件文档在数据目录中的镜像位置：`data/<原件父目录>/<fileId>.json`。 */
function dataDocRelativePath(file: FileMetadata): string {
  const parentDirectory = getRelativeParentDirectory(file.relativePath);
  const prefix = parentDirectory === '' ? '' : `${parentDirectory}/`;
  return `${DATA_PREFIX}${prefix}${file.fileId}.json`;
}

/**
 * 判断目标路径是否允许写入：只允许项目清单与数据目录下的 UUID 命名 JSON 文档。
 * 用于校验提交目标与恢复记录目标，防止借恢复记录越界写文件。
 */
function isAllowedTargetPath(relativePath: string): boolean {
  if (relativePath === MANIFEST_RELATIVE_PATH) {
    return true;
  }
  if (!relativePath.startsWith(DATA_PREFIX) || !relativePath.endsWith('.json')) {
    return false;
  }
  try {
    validateRelativePath(relativePath);
  } catch {
    return false;
  }
  const baseName = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  return UUID_JSON_FILE_PATTERN.test(baseName);
}

/** 取数据文档目标的文件标识主体；调用前应已确认路径合法。 */
function readDataTargetFileId(relativePath: string): string {
  const baseName = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  return baseName.slice(0, -'.json'.length);
}

/** 取数据文档目标的父目录（相对于项目根，使用 `/` 分隔）；根层返回 `data`。 */
function readDataTargetDirectory(relativePath: string): string {
  return relativePath.slice(0, relativePath.lastIndexOf('/'));
}

/**
 * 原子写入：先在目标目录创建独占临时文件并刷盘，再重命名覆盖目标。
 * 临时文件名使用固定前缀与 UUID，崩溃后可在打开时识别清理。
 */
async function atomicWrite(targetAbsPath: string, content: string): Promise<void> {
  const directory = path.dirname(targetAbsPath);
  const tempPath = path.join(
    directory,
    `${PROJECT_TEMP_FILE_PREFIX}${randomUUID()}.json`,
  );
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(tempPath, 'wx');
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(tempPath, targetAbsPath);
  } catch (error) {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  // 目录刷盘在部分平台（Windows）不受支持，失败不视为写入失败。
  await syncDirectoryBestEffort(directory);
}

/** 尽力同步目录项；不支持目录句柄的平台忽略错误。 */
async function syncDirectoryBestEffort(directory: string): Promise<void> {
  try {
    const handle = await fs.open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    return;
  }
}

/**
 * 递归遍历普通目录树：拒绝链接、重解析点（realpath 与期望路径不一致）与特殊文件；
 * 返回相对该目录的文件与子目录路径（`/` 分隔、已排序）。不跟随链接。
 */
async function walkRegularTree(
  baseAbsDirectory: string,
  tree: TreeLabel,
): Promise<{ files: string[]; directories: string[] }> {
  const files: string[] = [];
  const directories: string[] = [];
  const visit = async (directoryAbs: string, relativePrefix: string): Promise<void> => {
    const names = (await fs.readdir(directoryAbs)).sort();
    for (const name of names) {
      const entryAbs = path.join(directoryAbs, name);
      const relativePath = relativePrefix === '' ? name : `${relativePrefix}/${name}`;
      const labelPath = `${tree.prefix}/${relativePath}`;
      const stats = await lstatOrNull(entryAbs);
      if (stats === null) {
        continue;
      }
      if (stats.isSymbolicLink()) {
        throw new ProjectFilesError('CONFLICT', `${tree.label}包含链接：${labelPath}`);
      }
      const resolvedEntry = await fs.realpath(entryAbs);
      if (normalizeComparablePath(resolvedEntry) !== normalizeComparablePath(entryAbs)) {
        throw new ProjectFilesError('CONFLICT', `${tree.label}包含链接或重解析点：${labelPath}`);
      }
      if (stats.isDirectory()) {
        directories.push(relativePath);
        await visit(entryAbs, relativePath);
      } else if (stats.isFile()) {
        files.push(relativePath);
      } else {
        throw new ProjectFilesError('UNKNOWN_CONTENT', `${tree.label}包含不支持的条目：${labelPath}`);
      }
    }
  };
  await visit(baseAbsDirectory, '');
  return { files, directories };
}

/** 解析并校验服务端配置的已有项目根：必须是已存在的非链接目录，返回规范化真实路径。 */
async function resolveExistingRoot(input: string): Promise<string> {
  if (typeof input !== 'string' || input.trim().length === 0 || !path.isAbsolute(input)) {
    throw new ProjectFilesError('INVALID_ROOT', '项目根必须为已存在的绝对路径');
  }
  const resolved = path.resolve(input);
  const stats = await lstatOrNull(resolved);
  if (stats === null) {
    throw new ProjectFilesError('INVALID_ROOT', '项目根不存在');
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new ProjectFilesError('INVALID_ROOT', '项目根必须为非链接目录');
  }
  return fs.realpath(resolved);
}

/** 解析并校验初始化目标：根不存在或为空目录；存在非空、链接或非目录时拒绝。 */
async function resolveEmptyRootForInitialize(input: string): Promise<string> {
  if (typeof input !== 'string' || input.trim().length === 0 || !path.isAbsolute(input)) {
    throw new ProjectFilesError('INVALID_ROOT', '项目根必须为绝对路径');
  }
  const resolved = path.resolve(input);
  const stats = await lstatOrNull(resolved);
  if (stats === null) {
    return resolved;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new ProjectFilesError('INVALID_ROOT', '项目根必须为非链接目录');
  }
  const entries = await fs.readdir(resolved);
  if (entries.length > 0) {
    throw new ProjectFilesError('INVALID_ROOT', '仅能在空目录中初始化项目，拒绝覆盖已有内容');
  }
  return resolved;
}

/** 解析恢复记录的 UTC 日期时间字段，只校验格式与可解析性。 */
function isValidRecoveryTimestamp(value: string): boolean {
  return RECOVERY_UTC_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

/**
 * 解析并校验一份恢复记录文本；清单目标与文档目标的内容在应用前核对结构、身份与引用。
 * 任何不一致都抛出 RECOVERY_INVALID 或 RECOVERY_CONFLICT，保留记录原文。
 */
function parseRecoveryRecordText(
  text: string,
  fileName: string,
  relativePath: string,
  currentManifest: ProjectManifest,
): RecoveryRecord {
  const fail = (detail: string): never => {
    throw new ProjectFilesError('RECOVERY_INVALID', `恢复记录不合法（${relativePath}）：${detail}`);
  };
  const raw: unknown = (() => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return fail('不是有效的 JSON');
    }
  })();
  if (!isPlainObject(raw)) {
    return fail('顶层必须为对象');
  }
  const allowedKeys = new Set(['formatVersion', 'operationId', 'projectId', 'createdAt', 'targets']);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      return fail(`包含未知字段 ${key}`);
    }
  }
  if (raw.formatVersion !== RECOVERY_RECORD_FORMAT_VERSION) {
    return fail('格式代次不受支持');
  }
  const operationId = raw.operationId;
  if (typeof operationId !== 'string' || !LOWER_UUID_PATTERN.test(operationId)) {
    return fail('operationId 必须为小写 UUID');
  }
  if (`${operationId}.json` !== fileName) {
    return fail('operationId 与记录文件名不一致');
  }
  const projectId = raw.projectId;
  if (typeof projectId !== 'string' || !LOWER_UUID_PATTERN.test(projectId)) {
    return fail('projectId 必须为小写 UUID');
  }
  if (projectId !== currentManifest.projectId) {
    throw new ProjectFilesError(
      'RECOVERY_CONFLICT',
      `恢复记录的项目标识与清单不一致（${relativePath}）`,
    );
  }
  const createdAt = raw.createdAt;
  if (typeof createdAt !== 'string' || !isValidRecoveryTimestamp(createdAt)) {
    return fail('createdAt 必须为带 Z 的 UTC 日期时间');
  }
  const rawTargets = raw.targets;
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    return fail('targets 必须为非空数组');
  }

  const targetKeys = new Set(['relativePath', 'oldSha256', 'newSha256', 'content']);
  const seenPaths = new Set<string>();
  const targets: RecoveryTarget[] = [];
  let effectiveManifest: ProjectManifest | null = null;

  for (const rawTarget of rawTargets) {
    if (!isPlainObject(rawTarget)) {
      return fail('目标必须为对象');
    }
    for (const key of Object.keys(rawTarget)) {
      if (!targetKeys.has(key)) {
        return fail(`目标包含未知字段 ${key}`);
      }
    }
    const targetPath = rawTarget.relativePath;
    if (typeof targetPath !== 'string' || !isAllowedTargetPath(targetPath)) {
      return fail('目标路径不在允许范围');
    }
    if (seenPaths.has(targetPath)) {
      return fail(`目标路径重复：${targetPath}`);
    }
    seenPaths.add(targetPath);

    const oldSha256 = rawTarget.oldSha256;
    if (oldSha256 !== null && (typeof oldSha256 !== 'string' || !SHA256_PATTERN.test(oldSha256))) {
      return fail('oldSha256 必须为 null 或 64 位小写十六进制摘要');
    }
    const newSha256 = rawTarget.newSha256;
    if (newSha256 !== null && (typeof newSha256 !== 'string' || !SHA256_PATTERN.test(newSha256))) {
      return fail('newSha256 必须为 null 或 64 位小写十六进制摘要');
    }
    const content = rawTarget.content;
    if (content !== null && typeof content !== 'string') {
      return fail('content 必须为字符串或 null');
    }
    if ((newSha256 === null) !== (content === null)) {
      return fail('newSha256 与 content 必须同时为空或同时存在');
    }
    if (content !== null && newSha256 !== null && sha256Hex(content) !== newSha256) {
      return fail('content 与 newSha256 不一致');
    }
    if (targetPath === MANIFEST_RELATIVE_PATH) {
      if (content === null) {
        return fail('不允许删除项目清单');
      }
      let manifest: ProjectManifest;
      try {
        manifest = deserializeProjectManifest(content);
      } catch {
        return fail('清单目标内容不合法');
      }
      if (manifest.projectId !== projectId) {
        return fail('清单目标的 projectId 与恢复记录不一致');
      }
      effectiveManifest = manifest;
    }
    targets.push({ relativePath: targetPath, oldSha256, newSha256, content });
  }

  const manifestForDocs = effectiveManifest ?? currentManifest;
  for (const target of targets) {
    if (!target.relativePath.startsWith(DATA_PREFIX) || target.content === null) {
      continue;
    }
    let file: FileMetadata;
    try {
      file = deserializeFileMetadata(target.content);
    } catch {
      return fail(`文档目标内容不合法：${target.relativePath}`);
    }
    const expectedFileId = readDataTargetFileId(target.relativePath);
    if (file.fileId !== expectedFileId) {
      return fail(`文档目标的 fileId 与文件名不一致：${target.relativePath}`);
    }
    const targetDirectory = readDataTargetDirectory(target.relativePath);
    const expectedDirectory = `${DATA_PREFIX}${getRelativeParentDirectory(file.relativePath)}`.replace(
      /\/$/,
      '',
    );
    if (targetDirectory !== expectedDirectory) {
      return fail(`文档目标所在目录与 relativePath 不一致：${target.relativePath}`);
    }
    const referenceIssues = validateFileReferences(file, manifestForDocs);
    if (referenceIssues.length > 0) {
      return fail(`文档目标的引用不一致：${target.relativePath}`);
    }
  }

  return { formatVersion: RECOVERY_RECORD_FORMAT_VERSION, operationId, projectId, createdAt, targets };
}

/**
 * 项目目录访问入口：打开项目后提供只读快照、显式纳管、元数据提交与关闭。
 * 同一规范化根路径在当前进程内只能打开一次；跨进程通过 config/project.lock 排他。
 */
export class ProjectFiles {
  /** 当前进程内已打开的项目根（规范化、可比较形式）。 */
  private static readonly openRoots = new Set<string>();

  /** 项目根的真实绝对路径；只在本模块内部使用，不对外返回。 */
  private readonly rootPath: string;

  /** 写锁文件路径。 */
  private readonly lockPath: string;

  /** 当前清单（规范化）。 */
  private manifest: ProjectManifest | null = null;

  /** 清单文件磁盘原始内容的摘要，用于提交时判断外部修改。 */
  private manifestDigest = '';

  /** 以文件标识为键的逐文件文档与磁盘摘要。 */
  private docs = new Map<string, DocRecord>();

  /** 缺少原件的文档标识（已排序）。 */
  private missingIds: string[] = [];

  /** 本实例持有的写锁令牌。 */
  private lockToken: string | null = null;

  /** 串行化写操作的队列。 */
  private queue: Promise<void> = Promise.resolve();

  /** 是否正在关闭。 */
  private closing = false;

  /** 是否已关闭。 */
  private closed = false;

  /** 写入中断后实例不可继续使用，必须关闭后重新打开恢复。 */
  private unusable = false;

  private constructor(rootPath: string) {
    this.rootPath = rootPath;
    this.lockPath = path.join(rootPath, PROJECT_CONFIG_DIRECTORY, PROJECT_LOCK_FILE);
  }

  /**
   * 显式初始化一个空项目：根不存在或为空目录时创建 config/files/data、恢复目录与清单。
   * 非空目录、已有项目、链接根或非法清单一律拒绝，且不在被拒绝的目录里产生任何内容。
   */
  static async initialize(root: string, options: InitializeProjectOptions): Promise<ProjectFiles> {
    try {
      if (!isPlainObject(options)) {
        throw new ProjectFilesError('INVALID_INPUT', '初始化选项必须为对象');
      }
      const allowedOptions = new Set(['name', 'tags', 'groups', 'projectId', 'now']);
      for (const key of Object.keys(options)) {
        if (!allowedOptions.has(key)) {
          throw new ProjectFilesError('INVALID_INPUT', `初始化选项包含未知字段：${key}`);
        }
      }
      const resolvedRoot = await resolveEmptyRootForInitialize(root);
      const nowText = readDateOption(options.now, () => new Date());
      const manifest = parseManifestInput(
        {
          formatVersion: METADATA_FORMAT_VERSION,
          projectId: options.projectId ?? randomUUID(),
          revision: 1,
          createdAt: nowText,
          updatedAt: nowText,
          name: options.name,
          tags: options.tags ?? [],
          groups: options.groups ?? [],
        },
        '初始项目清单',
      );

      await fs.mkdir(resolvedRoot, { recursive: true });
      const canonicalRoot = await fs.realpath(resolvedRoot);
      await fs.mkdir(path.join(canonicalRoot, PROJECT_CONFIG_DIRECTORY));
      await fs.mkdir(path.join(canonicalRoot, PROJECT_FILES_DIRECTORY));
      await fs.mkdir(path.join(canonicalRoot, PROJECT_DATA_DIRECTORY));
      await fs.mkdir(path.join(canonicalRoot, RECOVERY_RELATIVE_DIRECTORY));
      try {
        await atomicWrite(
          path.join(canonicalRoot, PROJECT_CONFIG_DIRECTORY, PROJECT_MANIFEST_FILE),
          serializeProjectManifest(manifest),
        );
      } catch (error) {
        throw new ProjectFilesError('CONFLICT', '无法写入项目清单：config/manifest.json', {
          cause: error,
        });
      }
      return await ProjectFiles.open(canonicalRoot);
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * 打开已有项目：核对布局、获取排他写锁、恢复未完成提交，再读取并校验清单与逐文件文档。
   * 缺少清单时拒绝打开，不自动创建或覆盖。
   */
  static async open(root: string): Promise<ProjectFiles> {
    const canonicalRoot = await resolveExistingRoot(root).catch((error: unknown) => {
      throw normalizeError(error);
    });
    const key = normalizeComparablePath(canonicalRoot);
    if (ProjectFiles.openRoots.has(key)) {
      throw new ProjectFilesError('ALREADY_OPEN', '该项目根已在当前进程中打开');
    }
    ProjectFiles.openRoots.add(key);
    const instance = new ProjectFiles(canonicalRoot);
    try {
      await instance.validateRootLayout();
      await instance.acquireLock();
      await instance.recoverAndLoad();
      return instance;
    } catch (error) {
      await instance.releaseLockAndUnregister();
      throw normalizeError(error);
    }
  }

  /** 返回只读快照的深拷贝；文件按相对路径与文件标识排序。 */
  async read(): Promise<ProjectSnapshot> {
    this.assertAccepting();
    return this.buildSnapshot();
  }

  /** 同步返回只读快照的深拷贝。 */
  get snapshot(): ProjectSnapshot {
    this.assertAccepting();
    return this.buildSnapshot();
  }

  /**
   * 重新扫描原件目录并更新缺失标记，返回最新快照。
   * 只读对账，不纳管新原件，也不改动已有归属。
   */
  async refresh(): Promise<ProjectSnapshot> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      await this.refreshMissingIds();
      return this.buildSnapshot();
    });
  }

  /**
   * 扫描原件与文档的差异候选：未纳管的新原件与缺少原件的文档标识。
   * 只列出候选，不自动创建或删除任何文档。
   */
  async scanCandidates(): Promise<ProjectCandidates> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      const originals = await this.scanOriginalFiles();
      const claimedPaths = new Set<string>();
      for (const record of this.docs.values()) {
        claimedPaths.add(record.file.relativePath);
      }
      const newPaths = [...originals].filter((relativePath) => !claimedPaths.has(relativePath)).sort();
      this.missingIds = computeMissingIds(this.docs, originals);
      return { newPaths, missingIds: [...this.missingIds] };
    });
  }

  /**
   * 显式确认纳管一个原件：生成新文件标识与空标签（或指定在用标签）的逐文件文档，
   * 记录原件大小与修改时间观察值。未确认、原件不存在、已被占用或标签非法时拒绝。
   */
  async adoptFile(relativePath: string, options: AdoptFileOptions): Promise<FileMetadata> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      if (!isPlainObject(options)) {
        throw new ProjectFilesError('INVALID_INPUT', '纳管选项必须为对象');
      }
      for (const key of Object.keys(options)) {
        if (key !== 'confirm' && key !== 'tagIds' && key !== 'now') {
          throw new ProjectFilesError('INVALID_INPUT', `纳管选项包含未知字段：${key}`);
        }
      }
      if (options.confirm !== true) {
        throw new ProjectFilesError(
          'CONFIRMATION_REQUIRED',
          '纳管原文件需要显式确认（confirm: true）',
        );
      }
      const manifest = this.requireManifest();
      const originalRelativePath = validateInputRelativePath(relativePath, '原件路径');
      const originals = await this.scanOriginalFiles();
      if (!originals.has(originalRelativePath)) {
        throw new ProjectFilesError('NOT_FOUND', `原件不存在：files/${originalRelativePath}`);
      }
      for (const record of this.docs.values()) {
        if (record.file.relativePath === originalRelativePath) {
          throw new ProjectFilesError(
            'CONFLICT',
            `原件已被已有文档占用：files/${originalRelativePath}`,
          );
        }
      }

      const tagIds: string[] = [];
      if (options.tagIds !== undefined) {
        if (
          !Array.isArray(options.tagIds) ||
          options.tagIds.some((tagId) => typeof tagId !== 'string')
        ) {
          throw new ProjectFilesError('INVALID_INPUT', 'tagIds 必须为字符串数组');
        }
        for (const rawTagId of options.tagIds) {
          const tagId = rawTagId.toLowerCase();
          const tag = manifest.tags.find((item) => item.id === tagId);
          if (tag === undefined) {
            throw new ProjectFilesError('INVALID_INPUT', `纳管引用了不存在的标签：${tagId}`);
          }
          if (tag.retired) {
            throw new ProjectFilesError('INVALID_INPUT', `纳管不能使用已停用的标签：${tagId}`);
          }
          tagIds.push(tagId);
        }
      }

      const stats = await this.statOriginal(originalRelativePath);
      const nowText = readDateOption(options.now, () => new Date());
      const file = parseFileInput(
        {
          formatVersion: METADATA_FORMAT_VERSION,
          projectId: manifest.projectId,
          revision: 1,
          createdAt: nowText,
          updatedAt: nowText,
          fileId: randomUUID(),
          relativePath: originalRelativePath,
          tagIds,
          observation: {
            sizeBytes: String(stats.size),
            modifiedAt: stats.mtime.toISOString(),
          },
        },
        '纳管后的逐文件元数据',
      );
      await this.commitInternal({ files: [file] });
      return structuredClone(file);
    });
  }

  /**
   * 外部移动原件后显式重新绑定文件身份：只修改项目元数据，不移动或删除任何原件。
   * 要求显式确认、调用方预期修订与当前一致、旧路径原件确实缺失、新路径是未被其他文档占用的普通文件；
   * 保留 fileId、标签与来源，更新相对路径、修订、业务更新时间与原件观察值。
   * 跨目录时先发布新镜像文档再清理旧文档，多目标恢复记录可中断重放。
   */
  async rebindFile(
    fileIdRaw: string,
    relativePath: string,
    options: RebindFileOptions,
  ): Promise<FileMetadata> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      if (!isPlainObject(options)) {
        throw new ProjectFilesError('INVALID_INPUT', '重新绑定选项必须为对象');
      }
      for (const key of Object.keys(options)) {
        if (key !== 'confirm' && key !== 'expectedRevision' && key !== 'now') {
          throw new ProjectFilesError('INVALID_INPUT', `重新绑定选项包含未知字段：${key}`);
        }
      }
      if (options.confirm !== true) {
        throw new ProjectFilesError(
          'CONFIRMATION_REQUIRED',
          '重新绑定原文件需要显式确认（confirm: true）',
        );
      }
      if (
        typeof options.expectedRevision !== 'number' ||
        !Number.isSafeInteger(options.expectedRevision) ||
        options.expectedRevision < 1
      ) {
        throw new ProjectFilesError('INVALID_INPUT', '预期文件修订号必须为正整数');
      }
      if (typeof fileIdRaw !== 'string' || fileIdRaw.trim() === '') {
        throw new ProjectFilesError('INVALID_INPUT', '文件标识必须为非空字符串');
      }
      const fileId = fileIdRaw.trim().toLowerCase();
      const targetRelativePath = validateInputRelativePath(relativePath, '目标原件路径');
      this.requireManifest();

      const record = this.docs.get(fileId);
      if (record === undefined) {
        throw new ProjectFilesError('NOT_FOUND', `文件不存在：${fileId}`);
      }
      const existing = record.file;
      if (existing.revision !== options.expectedRevision) {
        throw new ProjectFilesError(
          'CONFLICT',
          `文件修订已变化（当前 ${existing.revision}），请重新加载后再试`,
        );
      }
      if (targetRelativePath === existing.relativePath) {
        throw new ProjectFilesError(
          'INVALID_INPUT',
          `目标路径与文件当前路径相同，无需重新绑定：files/${targetRelativePath}`,
        );
      }
      for (const other of this.docs.values()) {
        if (other.file.fileId === fileId) {
          continue;
        }
        if (other.file.relativePath === targetRelativePath) {
          throw new ProjectFilesError(
            'CONFLICT',
            `目标原件已被其他文件占用：files/${targetRelativePath}`,
          );
        }
      }

      // 目标必须是原件目录中真实存在的普通文件，且尚未被任何文档占用（前面已核对占用）。
      const originals = await this.scanOriginalFiles();
      if (!originals.has(targetRelativePath)) {
        throw new ProjectFilesError(
          'NOT_FOUND',
          `目标原件不存在或不是普通文件：files/${targetRelativePath}`,
        );
      }
      const stats = await this.statOriginal(targetRelativePath);
      // 服务端再次核对旧路径确实缺失；旧原件仍在时拒绝重新绑定，避免误把仍存在的文件改绑到别处。
      const oldOriginalRelativePath = `${PROJECT_FILES_DIRECTORY}/${existing.relativePath}`;
      if ((await this.inspectChain(oldOriginalRelativePath)) === 'exists') {
        throw new ProjectFilesError(
          'CONFLICT',
          `旧路径原件仍然存在，拒绝重新绑定：files/${existing.relativePath}`,
        );
      }
      const nowText = readDateOption(options.now, () => new Date());
      const nextFile: FileMetadata = {
        formatVersion: existing.formatVersion,
        projectId: existing.projectId,
        revision: existing.revision + 1,
        createdAt: existing.createdAt,
        updatedAt: nowText,
        fileId: existing.fileId,
        relativePath: targetRelativePath,
        tagIds: [...existing.tagIds],
        observation: {
          sizeBytes: String(stats.size),
          modifiedAt: stats.mtime.toISOString(),
        },
      };
      if (existing.source !== undefined) {
        nextFile.source = { ...existing.source };
      }
      const parsed = parseFileInput(nextFile, '重新绑定后的逐文件元数据');
      await this.commitInternal({ files: [parsed] });
      return structuredClone(parsed);
    });
  }

  /**
   * 提交清单与/或逐文件文档（完整替换清单，文档按文件标识覆盖或新建）。
   * 多个目标时先持久化恢复记录再逐个原子发布；全部成功并更新内存状态后清理恢复记录。
   * 任何身份、引用、路径或外部修改冲突都在写入前拒绝。
   */
  async commit(request: ProjectCommitRequest): Promise<ProjectCommitResult> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      const snapshot = await this.commitInternal(request);
      return { snapshot };
    });
  }

  /** 关闭项目：等待排队中的写入，再释放写锁并允许重新打开。 */
  async close(): Promise<void> {
    this.closing = true;
    await this.queue;
    if (!this.closed) {
      this.closed = true;
      await this.releaseLockAndUnregister();
    }
  }

  /** 检查实例是否仍可使用。 */
  private assertUsable(): void {
    if (this.closed) {
      throw new ProjectFilesError('CLOSED', '项目已关闭');
    }
    if (this.unusable) {
      throw new ProjectFilesError(
        'RECOVERY_REQUIRED',
        '项目存在未完成的写入恢复记录，请关闭后重新打开',
      );
    }
  }

  /**
   * 检查实例是否还接受新操作：关闭流程开始后拒绝新调用，
   * 但已排队的写入会继续完成，避免丢失已受理的提交。
   */
  private assertAccepting(): void {
    if (this.closing) {
      throw new ProjectFilesError('CLOSED', '项目正在关闭，不再接受新操作');
    }
    this.assertUsable();
  }

  /** 返回已加载的清单，防止未打开完成时访问。 */
  private requireManifest(): ProjectManifest {
    if (this.manifest === null) {
      throw new ProjectFilesError('RECOVERY_REQUIRED', '项目清单尚未加载');
    }
    return this.manifest;
  }

  /** 串行执行写操作并把任意异常归一为 ProjectFilesError。 */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(() => task());
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run.catch((error: unknown) => {
      throw normalizeError(error);
    });
  }

  /** 校验根布局：根下只允许 config/files/data，配置目录只允许清单、写锁与恢复目录。 */
  private async validateRootLayout(): Promise<void> {
    const rootEntries = (await fs.readdir(this.rootPath)).sort();
    const expectedDirectories = [
      PROJECT_CONFIG_DIRECTORY,
      PROJECT_DATA_DIRECTORY,
      PROJECT_FILES_DIRECTORY,
    ].sort();
    for (const name of rootEntries) {
      if (!expectedDirectories.includes(name)) {
        throw new ProjectFilesError('UNKNOWN_CONTENT', `项目根包含未知内容：${name}`);
      }
    }
    for (const name of expectedDirectories) {
      if (!rootEntries.includes(name)) {
        throw new ProjectFilesError('INVALID_LAYOUT', `项目根缺少固定子目录：${name}`);
      }
      await this.assertDirectory(
        path.join(this.rootPath, name),
        name,
        '项目根',
      );
    }

    const configAbs = path.join(this.rootPath, PROJECT_CONFIG_DIRECTORY);
    const configEntries = (await fs.readdir(configAbs)).sort();
    const allowedConfigEntries = new Set([
      PROJECT_MANIFEST_FILE,
      PROJECT_RECOVERY_DIRECTORY,
      PROJECT_LOCK_FILE,
    ]);
    for (const name of configEntries) {
      if (!allowedConfigEntries.has(name) && !isTempFileName(name)) {
        throw new ProjectFilesError('UNKNOWN_CONTENT', `配置目录包含未知内容：${CONFIG_PREFIX}/${name}`);
      }
    }
    if (!configEntries.includes(PROJECT_MANIFEST_FILE)) {
      throw new ProjectFilesError(
        'MANIFEST_MISSING',
        '缺少项目清单 config/manifest.json，拒绝自动初始化或重建',
      );
    }
    if (!configEntries.includes(PROJECT_RECOVERY_DIRECTORY)) {
      throw new ProjectFilesError('INVALID_LAYOUT', `配置目录缺少固定子目录：${RECOVERY_RELATIVE_DIRECTORY}`);
    }
    await this.assertFile(
      path.join(configAbs, PROJECT_MANIFEST_FILE),
      MANIFEST_RELATIVE_PATH,
      '配置目录',
    );
    await this.assertDirectory(
      path.join(configAbs, PROJECT_RECOVERY_DIRECTORY),
      RECOVERY_RELATIVE_DIRECTORY,
      '配置目录',
    );
    if (configEntries.includes(PROJECT_LOCK_FILE)) {
      await this.assertFile(
        path.join(configAbs, PROJECT_LOCK_FILE),
        `${CONFIG_PREFIX}/${PROJECT_LOCK_FILE}`,
        '配置目录',
      );
    }
  }

  /** 核对目录存在、非链接且真实路径与期望一致。 */
  private async assertDirectory(
    absPath: string,
    relativePath: string,
    label: string,
  ): Promise<void> {
    const stats = await lstatOrNull(absPath);
    if (stats === null) {
      throw new ProjectFilesError('INVALID_LAYOUT', `${label}缺少目录：${relativePath}`);
    }
    if (stats.isSymbolicLink()) {
      throw new ProjectFilesError('CONFLICT', `${label}包含链接：${relativePath}`);
    }
    if (!stats.isDirectory()) {
      throw new ProjectFilesError('INVALID_LAYOUT', `${label}路径不是目录：${relativePath}`);
    }
    const real = await fs.realpath(absPath);
    if (normalizeComparablePath(real) !== normalizeComparablePath(absPath)) {
      throw new ProjectFilesError('CONFLICT', `${label}包含链接或重解析点：${relativePath}`);
    }
  }

  /** 核对普通文件存在、非链接且真实路径与期望一致。 */
  private async assertFile(absPath: string, relativePath: string, label: string): Promise<void> {
    const stats = await lstatOrNull(absPath);
    if (stats === null) {
      throw new ProjectFilesError('INVALID_LAYOUT', `${label}缺少文件：${relativePath}`);
    }
    if (stats.isSymbolicLink()) {
      throw new ProjectFilesError('CONFLICT', `${label}包含链接：${relativePath}`);
    }
    if (!stats.isFile()) {
      throw new ProjectFilesError('INVALID_LAYOUT', `${label}路径不是普通文件：${relativePath}`);
    }
    const real = await fs.realpath(absPath);
    if (normalizeComparablePath(real) !== normalizeComparablePath(absPath)) {
      throw new ProjectFilesError('CONFLICT', `${label}包含链接或重解析点：${relativePath}`);
    }
  }

  /** 获取跨进程写锁：独占创建 config/project.lock；已存在时拒绝，不按年龄抢占。 */
  private async acquireLock(): Promise<void> {
    const token = randomUUID();
    const payload = `${JSON.stringify({
      pid: process.pid,
      token,
      openedAt: new Date().toISOString(),
    })}\n`;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(this.lockPath, 'wx');
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      const stats = await fs.lstat(this.lockPath);
      if (!stats.isFile()) {
        throw new ProjectFilesError('CONFLICT', `写锁不是普通文件：${CONFIG_PREFIX}/${PROJECT_LOCK_FILE}`);
      }
      this.lockToken = token;
    } catch (error) {
      if (handle !== undefined) {
        await handle.close().catch(() => undefined);
      }
      if (error instanceof ProjectFilesError) {
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new ProjectFilesError(
          'LOCKED',
          `该项目已被其他进程占用：${CONFIG_PREFIX}/${PROJECT_LOCK_FILE}`,
        );
      }
      throw new ProjectFilesError('CONFLICT', `无法创建项目写锁：${CONFIG_PREFIX}/${PROJECT_LOCK_FILE}`, {
        cause: error,
      });
    }
  }

  /** 释放写锁并注销进程内打开登记；仅当锁文件仍属于本实例时删除。 */
  private async releaseLockAndUnregister(): Promise<void> {
    const token = this.lockToken;
    this.lockToken = null;
    if (token !== null) {
      try {
        const raw = await fs.readFile(this.lockPath, 'utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw) as unknown;
        } catch {
          parsed = null;
        }
        if (isPlainObject(parsed) && parsed.token === token) {
          await fs.unlink(this.lockPath);
        }
      } catch {
        // 锁文件已不存在或不可读：不删除他人内容，留给下次打开核验。
      }
    }
    ProjectFiles.openRoots.delete(normalizeComparablePath(this.rootPath));
  }

  /** 恢复未完成提交并加载磁盘状态。 */
  private async recoverAndLoad(): Promise<void> {
    const appliedRecordPaths: string[] = [];
    await this.replayRecoveryRecords(appliedRecordPaths);
    await this.cleanupTempFiles();
    await this.loadDiskState();
    // 只有在完整状态加载与引用校验通过后才清理已完成的恢复记录。
    for (const recordRelativePath of appliedRecordPaths) {
      await this.deleteFileSafe(recordRelativePath);
    }
  }

  /** 按创建时间顺序重放 config/recovery 下的恢复记录；冲突时保留现场并拒绝打开。 */
  private async replayRecoveryRecords(appliedRecordPaths: string[]): Promise<void> {
    const recoveryAbs = path.join(this.rootPath, RECOVERY_RELATIVE_DIRECTORY);
    const names = (await fs.readdir(recoveryAbs)).sort();
    const recordNames: string[] = [];
    for (const name of names) {
      if (isTempFileName(name)) {
        continue;
      }
      if (!UUID_JSON_FILE_PATTERN.test(name)) {
        throw new ProjectFilesError(
          'RECOVERY_INVALID',
          `恢复目录包含未知内容：${RECOVERY_RELATIVE_DIRECTORY}/${name}`,
        );
      }
      recordNames.push(name);
    }
    if (recordNames.length === 0) {
      return;
    }

    const rawRecords: Array<{ name: string; relativePath: string; text: string; createdAt: string }> = [];
    for (const name of recordNames) {
      const relativePath = `${RECOVERY_RELATIVE_DIRECTORY}/${name}`;
      const file = await this.readFileSafe(relativePath, false);
      if (file === null) {
        throw new ProjectFilesError('RECOVERY_INVALID', `恢复记录不可读：${relativePath}`);
      }
      let createdAt = '';
      try {
        const parsed: unknown = JSON.parse(file.text);
        if (isPlainObject(parsed) && typeof parsed.createdAt === 'string') {
          createdAt = parsed.createdAt;
        }
      } catch {
        createdAt = '';
      }
      rawRecords.push({ name, relativePath, text: file.text, createdAt });
    }
    rawRecords.sort((left, right) => {
      if (left.createdAt !== right.createdAt) {
        return left.createdAt < right.createdAt ? -1 : 1;
      }
      return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    });

    for (const rawRecord of rawRecords) {
      const manifestInfo = await this.readManifestRaw();
      const record = parseRecoveryRecordText(
        rawRecord.text,
        rawRecord.name,
        rawRecord.relativePath,
        manifestInfo.manifest,
      );
      await this.applyRecoveryRecord(record);
      appliedRecordPaths.push(rawRecord.relativePath);
    }
  }

  /** 重放一条恢复记录：已是新版的跳过，仍是旧版的继续，内容未知的保留证据并拒绝。 */
  private async applyRecoveryRecord(record: RecoveryRecord): Promise<void> {
    for (const target of record.targets) {
      const current = await this.readFileSafe(target.relativePath, true);
      const currentSha = current === null ? null : current.digest;
      if (currentSha === target.newSha256) {
        continue;
      }
      if (currentSha === target.oldSha256) {
        if (target.content === null) {
          await this.deleteFileSafe(target.relativePath);
        } else {
          await this.writeFileSafe(target.relativePath, target.content);
        }
        continue;
      }
      throw new ProjectFilesError(
        'RECOVERY_CONFLICT',
        `恢复记录 ${record.operationId} 与当前内容冲突，保留现场等待人工处理：${target.relativePath}`,
      );
    }
  }

  /** 清理本应用遗留的原子写入临时文件（固定前缀 + UUID）；链接与未知内容不删除。 */
  private async cleanupTempFiles(): Promise<void> {
    const configTree = await walkRegularTree(path.join(this.rootPath, PROJECT_CONFIG_DIRECTORY), {
      label: '配置目录',
      prefix: CONFIG_PREFIX,
    });
    const dataTree = await walkRegularTree(path.join(this.rootPath, PROJECT_DATA_DIRECTORY), {
      label: '数据目录',
      prefix: PROJECT_DATA_DIRECTORY,
    });
    const tempFiles: string[] = [];
    for (const relativePath of configTree.files) {
      if (isTempFileName(path.posix.basename(relativePath))) {
        tempFiles.push(`${CONFIG_PREFIX}/${relativePath}`);
      }
    }
    for (const relativePath of dataTree.files) {
      if (isTempFileName(path.posix.basename(relativePath))) {
        tempFiles.push(`${DATA_PREFIX}${relativePath}`);
      }
    }
    for (const relativePath of tempFiles) {
      await this.deleteFileSafe(relativePath);
    }
  }

  /** 从磁盘加载清单、逐文件文档与原件扫描结果，校验全部引用关系。 */
  private async loadDiskState(): Promise<void> {
    const manifestInfo = await this.readManifestRaw();
    const dataTree = await walkRegularTree(path.join(this.rootPath, PROJECT_DATA_DIRECTORY), {
      label: '数据目录',
      prefix: PROJECT_DATA_DIRECTORY,
    });

    const docs = new Map<string, DocRecord>();
    const files: FileMetadata[] = [];
    for (const relativePath of dataTree.files) {
      const docRelativePath = `${DATA_PREFIX}${relativePath}`;
      const baseName = path.posix.basename(relativePath);
      if (isTempFileName(baseName)) {
        continue;
      }
      if (!UUID_JSON_FILE_PATTERN.test(baseName)) {
        throw new ProjectFilesError('UNKNOWN_CONTENT', `数据目录包含未知内容：${docRelativePath}`);
      }
      const fileInfo = await this.readFileSafe(docRelativePath, false);
      if (fileInfo === null) {
        throw new ProjectFilesError('CONFLICT', `逐文件文档不可读：${docRelativePath}`);
      }
      let file: FileMetadata;
      try {
        file = deserializeFileMetadata(fileInfo.text);
      } catch (error) {
        const detail = error instanceof MetadataValidationError ? error.message : '内容不合法';
        throw new ProjectFilesError(
          'INVALID_METADATA',
          `逐文件文档不合法（${docRelativePath}）：${detail}`,
          { cause: error },
        );
      }
      const stem = baseName.slice(0, -'.json'.length);
      if (file.fileId !== stem) {
        throw new ProjectFilesError('CONFLICT', `文档文件名与 fileId 不一致：${docRelativePath}`);
      }
      const directoryRelative = readDataTargetDirectory(docRelativePath);
      const expectedDirectory = `${DATA_PREFIX}${getRelativeParentDirectory(file.relativePath)}`.replace(
        /\/$/,
        '',
      );
      if (directoryRelative !== expectedDirectory) {
        throw new ProjectFilesError(
          'CONFLICT',
          `文档所在镜像目录与 relativePath 不一致：${docRelativePath}`,
        );
      }
      if (docs.has(file.fileId)) {
        throw new ProjectFilesError('CONFLICT', `文件标识重复：${docRelativePath}`);
      }
      docs.set(file.fileId, { file, docRelativePath, digest: fileInfo.digest });
      files.push(file);
    }

    const issues = validateFileSet(manifestInfo.manifest, files);
    if (issues.length > 0) {
      const first = issues[0];
      const detail = first === undefined ? '' : `：${first.path}：${first.message}`;
      throw new ProjectFilesError('INVALID_METADATA', `元数据引用不一致${detail}`);
    }

    const originals = await this.scanOriginalFiles();
    this.manifest = manifestInfo.manifest;
    this.manifestDigest = manifestInfo.digest;
    this.docs = docs;
    this.missingIds = computeMissingIds(docs, originals);
  }

  /** 读取并规范化项目清单文件，返回清单与磁盘原始摘要。 */
  private async readManifestRaw(): Promise<ManifestFileInfo> {
    const file = await this.readFileSafe(MANIFEST_RELATIVE_PATH, true);
    if (file === null) {
      throw new ProjectFilesError(
        'MANIFEST_MISSING',
        '缺少项目清单 config/manifest.json，拒绝自动初始化或重建',
      );
    }
    let manifest: ProjectManifest;
    try {
      manifest = deserializeProjectManifest(file.text);
    } catch (error) {
      const detail = error instanceof MetadataValidationError ? error.message : '内容不合法';
      throw new ProjectFilesError('INVALID_MANIFEST', `项目清单不合法：${detail}`, {
        cause: error,
      });
    }
    return { manifest, digest: file.digest };
  }

  /** 扫描原件目录，返回全部原件的相对路径集合；遇到链接或特殊条目抛出冲突。 */
  private async scanOriginalFiles(): Promise<Set<string>> {
    const tree = await walkRegularTree(path.join(this.rootPath, PROJECT_FILES_DIRECTORY), {
      label: '原件目录',
      prefix: PROJECT_FILES_DIRECTORY,
    });
    return new Set(tree.files);
  }

  /** 重新计算缺失原件对应的文档标识。 */
  private async refreshMissingIds(): Promise<void> {
    const originals = await this.scanOriginalFiles();
    this.missingIds = computeMissingIds(this.docs, originals);
  }

  /** 确认原件存在、为非链接普通文件并返回其状态（跟随逐段核对后的路径）。 */
  private async statOriginal(relativePath: string): Promise<import('node:fs').Stats> {
    const rootRelativePath = `${PROJECT_FILES_DIRECTORY}/${relativePath}`;
    const state = await this.inspectChain(rootRelativePath);
    if (state === 'missing') {
      throw new ProjectFilesError('NOT_FOUND', `原件不存在：${rootRelativePath}`);
    }
    const stats = await fs.lstat(this.absolutePath(rootRelativePath));
    if (!stats.isFile()) {
      throw new ProjectFilesError('CONFLICT', `原件路径不是普通文件：${rootRelativePath}`);
    }
    return stats;
  }

  /** 把已校验的相对路径转换为绝对路径；只在模块内部使用，不对外返回。 */
  private absolutePath(relativePath: string): string {
    return path.join(this.rootPath, ...relativePath.split('/'));
  }

  /**
   * 逐段核对项目根内路径：拒绝链接、重解析点与非目录中间段。
   * 返回 'missing' 表示某一段尚不存在（可用于新建目标），'exists' 表示整条路径都存在。
   */
  private async inspectChain(relativePath: string): Promise<'missing' | 'exists'> {
    const segments = relativePath.split('/');
    let current = this.rootPath;
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index] ?? '';
      current = path.join(current, segment);
      const partialRelativePath = segments.slice(0, index + 1).join('/');
      const stats = await lstatOrNull(current);
      if (stats === null) {
        return 'missing';
      }
      if (stats.isSymbolicLink()) {
        throw new ProjectFilesError('CONFLICT', `路径包含链接：${partialRelativePath}`);
      }
      const real = await fs.realpath(current);
      if (normalizeComparablePath(real) !== normalizeComparablePath(current)) {
        throw new ProjectFilesError('CONFLICT', `路径包含链接或重解析点：${partialRelativePath}`);
      }
      if (index < segments.length - 1) {
        if (!stats.isDirectory()) {
          throw new ProjectFilesError('CONFLICT', `路径不是目录：${partialRelativePath}`);
        }
      } else if (!stats.isDirectory() && !stats.isFile()) {
        throw new ProjectFilesError('UNKNOWN_CONTENT', `路径类型不受支持：${partialRelativePath}`);
      }
    }
    return 'exists';
  }

  /** 确保项目根内的一串目录存在且全部为普通目录；缺失段逐级创建并立即核对。 */
  private async ensureDirectoryChain(relativeDirectory: string): Promise<void> {
    if (relativeDirectory === '') {
      return;
    }
    const segments = relativeDirectory.split('/');
    let current = this.rootPath;
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index] ?? '';
      current = path.join(current, segment);
      const partialRelativePath = segments.slice(0, index + 1).join('/');
      let stats = await lstatOrNull(current);
      if (stats === null) {
        try {
          await fs.mkdir(current);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw new ProjectFilesError('CONFLICT', `无法创建目录：${partialRelativePath}`, {
              cause: error,
            });
          }
        }
        stats = await fs.lstat(current);
      }
      if (stats.isSymbolicLink()) {
        throw new ProjectFilesError('CONFLICT', `路径包含链接：${partialRelativePath}`);
      }
      if (!stats.isDirectory()) {
        throw new ProjectFilesError('CONFLICT', `路径不是目录：${partialRelativePath}`);
      }
      const real = await fs.realpath(current);
      if (normalizeComparablePath(real) !== normalizeComparablePath(current)) {
        throw new ProjectFilesError('CONFLICT', `路径包含链接或重解析点：${partialRelativePath}`);
      }
    }
  }

  /** 安全读取普通文件，返回 UTF-8 文本与原始摘要；不存在时可返回 null。 */
  private async readFileSafe(
    relativePath: string,
    missingOk: boolean,
  ): Promise<{ text: string; digest: string } | null> {
    const state = await this.inspectChain(relativePath);
    if (state === 'missing') {
      if (missingOk) {
        return null;
      }
      throw new ProjectFilesError('NOT_FOUND', `文件不存在：${relativePath}`);
    }
    const absPath = this.absolutePath(relativePath);
    const stats = await fs.lstat(absPath);
    if (!stats.isFile()) {
      throw new ProjectFilesError('CONFLICT', `路径不是普通文件：${relativePath}`);
    }
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(absPath);
    } catch (error) {
      throw new ProjectFilesError('CONFLICT', `无法读取文件：${relativePath}`, { cause: error });
    }
    return { text: buffer.toString('utf8'), digest: sha256Hex(buffer) };
  }

  /** 安全原子写入普通文件：核对父目录链后使用同目录临时文件替换，不跟随链接。 */
  private async writeFileSafe(relativePath: string, content: string): Promise<void> {
    const parentDirectory = getRelativeParentDirectory(relativePath);
    if (parentDirectory !== '') {
      await this.ensureDirectoryChain(parentDirectory);
    }
    const state = await this.inspectChain(relativePath);
    if (state === 'exists') {
      const stats = await fs.lstat(this.absolutePath(relativePath));
      if (!stats.isFile()) {
        throw new ProjectFilesError('CONFLICT', `路径不是普通文件：${relativePath}`);
      }
    }
    try {
      await atomicWrite(this.absolutePath(relativePath), content);
    } catch (error) {
      throw new ProjectFilesError('CONFLICT', `无法写入文件：${relativePath}`, { cause: error });
    }
  }

  /** 安全删除项目根内的普通文件；目标不存在返回 false。 */
  private async deleteFileSafe(relativePath: string): Promise<boolean> {
    const state = await this.inspectChain(relativePath);
    if (state === 'missing') {
      return false;
    }
    const absPath = this.absolutePath(relativePath);
    const stats = await fs.lstat(absPath);
    if (!stats.isFile()) {
      throw new ProjectFilesError('CONFLICT', `路径不是普通文件：${relativePath}`);
    }
    try {
      await fs.unlink(absPath);
    } catch (error) {
      throw new ProjectFilesError('CONFLICT', `无法删除文件：${relativePath}`, { cause: error });
    }
    return true;
  }

  /** 提交的内部实现；调用方负责串行与可用性检查。 */
  private async commitInternal(request: ProjectCommitRequest): Promise<ProjectSnapshot> {
    const manifest = this.requireManifest();
    // 提交前核对清单文件未被外部修改；并发编辑要求重新加载，不以后写覆盖。
    const manifestOnDisk = await this.readFileSafe(MANIFEST_RELATIVE_PATH, false);
    if (manifestOnDisk === null || manifestOnDisk.digest !== this.manifestDigest) {
      throw new ProjectFilesError(
        'CONFLICT',
        `清单内容与打开时不一致或被外部修改，拒绝覆盖：${MANIFEST_RELATIVE_PATH}`,
      );
    }
    if (!isPlainObject(request)) {
      throw new ProjectFilesError('INVALID_INPUT', '提交内容必须为对象');
    }
    for (const key of Object.keys(request)) {
      if (key !== 'manifest' && key !== 'files') {
        throw new ProjectFilesError('INVALID_INPUT', `提交内容包含未知字段：${key}`);
      }
    }

    let nextManifest = manifest;
    if (request.manifest !== undefined) {
      nextManifest = parseManifestInput(request.manifest, '项目清单');
      if (nextManifest.projectId !== manifest.projectId) {
        throw new ProjectFilesError('CONFLICT', '项目标识不可修改');
      }
    }

    let providedFiles: FileMetadata[] | undefined;
    if (request.files !== undefined) {
      if (!Array.isArray(request.files)) {
        throw new ProjectFilesError('INVALID_INPUT', 'files 必须为数组');
      }
      const seenProvidedIds = new Set<string>();
      providedFiles = [];
      for (const item of request.files) {
        const file = parseFileInput(item, '逐文件元数据');
        if (file.projectId !== nextManifest.projectId) {
          throw new ProjectFilesError(
            'CONFLICT',
            `文件的项目标识与清单不一致：${file.fileId}`,
          );
        }
        if (seenProvidedIds.has(file.fileId)) {
          throw new ProjectFilesError('INVALID_INPUT', `提交包含重复的文件标识：${file.fileId}`);
        }
        seenProvidedIds.add(file.fileId);
        providedFiles.push(file);
      }
    }

    const mergedFiles = new Map<string, FileMetadata>();
    for (const record of this.docs.values()) {
      mergedFiles.set(record.file.fileId, record.file);
    }
    if (providedFiles !== undefined) {
      for (const file of providedFiles) {
        mergedFiles.set(file.fileId, file);
      }
    }
    const fileSetIssues = validateFileSet(nextManifest, [...mergedFiles.values()]);
    if (fileSetIssues.length > 0) {
      const first = fileSetIssues[0];
      const detail = first === undefined ? '' : `：${first.path}：${first.message}`;
      throw new ProjectFilesError('INVALID_INPUT', `提交后的元数据不一致${detail}`);
    }

    const targets: RecoveryTarget[] = [];
    const nextManifestContent = serializeProjectManifest(nextManifest);
    const manifestChanged =
      request.manifest !== undefined && nextManifestContent !== serializeProjectManifest(manifest);
    if (manifestChanged) {
      targets.push({
        relativePath: MANIFEST_RELATIVE_PATH,
        oldSha256: this.manifestDigest,
        newSha256: sha256Hex(nextManifestContent),
        content: nextManifestContent,
      });
    }
    if (providedFiles !== undefined) {
      for (const file of providedFiles) {
        const newDocRelativePath = dataDocRelativePath(file);
        const newContent = serializeFileMetadata(file);
        const existing = this.docs.get(file.fileId);
        if (existing !== undefined && existing.docRelativePath !== newDocRelativePath) {
          // 跨目录移动：先发布新镜像文档，再清理旧文档，两步在同一条恢复决定中；
          // 中断重放时即使只完成了新文档发布，也不会丢失该文件的最新内容。
          targets.push({
            relativePath: newDocRelativePath,
            oldSha256: null,
            newSha256: sha256Hex(newContent),
            content: newContent,
          });
          targets.push({
            relativePath: existing.docRelativePath,
            oldSha256: existing.digest,
            newSha256: null,
            content: null,
          });
        } else {
          const currentContent =
            existing === undefined ? null : serializeFileMetadata(existing.file);
          if (currentContent === newContent) {
            continue;
          }
          targets.push({
            relativePath: newDocRelativePath,
            oldSha256: existing?.digest ?? null,
            newSha256: sha256Hex(newContent),
            content: newContent,
          });
        }
      }
    }
    if (targets.length === 0) {
      return this.buildSnapshot();
    }

    this.validateTargets(targets);
    await this.preflightTargets(targets);
    await this.publishTargets(targets);

    if (manifestChanged) {
      this.manifest = nextManifest;
      this.manifestDigest = sha256Hex(nextManifestContent);
    }
    if (providedFiles !== undefined) {
      for (const file of providedFiles) {
        this.docs.set(file.fileId, {
          file,
          docRelativePath: dataDocRelativePath(file),
          digest: sha256Hex(serializeFileMetadata(file)),
        });
      }
    }
    await this.refreshMissingIds();
    return this.buildSnapshot();
  }

  /** 校验提交目标的路径合法性与内容摘要一致性，拒绝重复目标。 */
  private validateTargets(targets: readonly RecoveryTarget[]): void {
    const seenPaths = new Set<string>();
    for (const target of targets) {
      if (!isAllowedTargetPath(target.relativePath)) {
        throw new ProjectFilesError('INVALID_INPUT', `非法的提交目标：${target.relativePath}`);
      }
      if (seenPaths.has(target.relativePath)) {
        throw new ProjectFilesError('CONFLICT', `提交目标重复：${target.relativePath}`);
      }
      seenPaths.add(target.relativePath);
      if (target.content === null) {
        if (target.newSha256 !== null) {
          throw new ProjectFilesError('INVALID_INPUT', `删除目标的摘要必须为空：${target.relativePath}`);
        }
      } else if (
        target.newSha256 === null ||
        sha256Hex(target.content) !== target.newSha256
      ) {
        throw new ProjectFilesError('INVALID_INPUT', `提交目标内容与摘要不一致：${target.relativePath}`);
      }
    }
  }

  /**
   * 写入前核对每个目标的当前磁盘内容：必须仍是本实例看到的旧摘要（或按计划不存在）。
   * 外部修改或陌生内容一律拒绝覆盖。
   */
  private async preflightTargets(targets: readonly RecoveryTarget[]): Promise<void> {
    for (const target of targets) {
      const current = await this.readFileSafe(target.relativePath, true);
      const currentSha = current === null ? null : current.digest;
      if (currentSha !== target.oldSha256) {
        throw new ProjectFilesError(
          'CONFLICT',
          `目标内容与打开时不一致或存在未知内容，拒绝覆盖：${target.relativePath}`,
        );
      }
    }
  }

  /**
   * 发布提交目标：单目标直接原子替换/删除；多目标先持久化恢复记录，
   * 再逐目标发布，全部完成后删除恢复记录。中途失败时保留记录并让实例不可继续使用。
   */
  private async publishTargets(targets: readonly RecoveryTarget[]): Promise<void> {
    if (targets.length === 1) {
      const target = targets[0];
      if (target !== undefined) {
        await this.applyDirectTarget(target);
      }
      return;
    }
    const operationId = randomUUID();
    const record: RecoveryRecord = {
      formatVersion: RECOVERY_RECORD_FORMAT_VERSION,
      operationId,
      projectId: this.requireManifest().projectId,
      createdAt: new Date().toISOString(),
      targets: [...targets],
    };
    const recordRelativePath = `${RECOVERY_RELATIVE_DIRECTORY}/${operationId}.json`;
    const recordText = `${JSON.stringify(record, null, JSON_INDENT)}\n`;
    try {
      if ((await this.inspectChain(recordRelativePath)) === 'exists') {
        throw new ProjectFilesError('CONFLICT', '恢复记录文件名冲突');
      }
      await this.writeFileSafe(recordRelativePath, recordText);
    } catch (error) {
      throw new ProjectFilesError(
        'CONFLICT',
        `无法保存多目标提交的恢复记录：${recordRelativePath}`,
        { cause: error },
      );
    }
    // 恢复记录落稳后才发布正式目标；任何发布失败都保留记录并让实例停止写入。
    try {
      for (const target of targets) {
        await this.applyDirectTarget(target);
      }
    } catch (error) {
      this.unusable = true;
      throw new ProjectFilesError(
        'RECOVERY_REQUIRED',
        '写入中断，恢复记录已保留，请关闭后重新打开项目以继续恢复',
        { cause: error },
      );
    }
    try {
      await this.deleteFileSafe(recordRelativePath);
    } catch (error) {
      this.unusable = true;
      throw new ProjectFilesError(
        'RECOVERY_REQUIRED',
        '提交已完成但恢复记录清理失败，请关闭后重新打开项目核对',
        { cause: error },
      );
    }
  }

  /** 执行单个目标：写入内容或删除文件。 */
  private async applyDirectTarget(target: RecoveryTarget): Promise<void> {
    if (target.content === null) {
      await this.deleteFileSafe(target.relativePath);
      return;
    }
    await this.writeFileSafe(target.relativePath, target.content);
  }

  /** 构造快照的深拷贝，按相对路径与文件标识稳定排序。 */
  private buildSnapshot(): ProjectSnapshot {
    const manifest = this.requireManifest();
    const files = [...this.docs.values()]
      .map((record) => structuredClone(record.file))
      .sort((left, right) => {
        if (left.relativePath !== right.relativePath) {
          return left.relativePath < right.relativePath ? -1 : 1;
        }
        if (left.fileId !== right.fileId) {
          return left.fileId < right.fileId ? -1 : 1;
        }
        return 0;
      });
    return {
      manifest: structuredClone(manifest),
      files,
      missingIds: [...this.missingIds],
    };
  }
}

/** 按原件集合计算缺少原件的文档标识（已排序）。 */
function computeMissingIds(
  docs: ReadonlyMap<string, DocRecord>,
  originals: ReadonlySet<string>,
): string[] {
  const missing: string[] = [];
  for (const record of docs.values()) {
    if (!originals.has(record.file.relativePath)) {
      missing.push(record.file.fileId);
    }
  }
  return missing.sort();
}
