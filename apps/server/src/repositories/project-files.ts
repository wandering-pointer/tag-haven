/**
 * 项目目录读写：固定 config/files/data 布局、单写者排他、元数据原子写入与多目标恢复。
 *
 * 安全边界：
 * - 只接受服务端显式配置的绝对根路径，根下只允许 config、files、data 三个固定子目录。
 * - 任何受管路径逐段核对，拒绝链接、重解析点与越界路径；访问前核对实际目标仍在根内。
 * - 根、配置、数据与原件目录里的未知内容一律拒绝；损坏或冲突现场保留原文，不自动覆盖。
 * - 所有返回的路径均为相对项目根的写法，错误消息不包含绝对路径。
 */

import { MaintenanceStopped, type MaintenanceTask } from '../lib/maintenance-task.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import path from 'node:path';
import { IMAGE_INDEX_VERSION } from '@tag-haven/shared';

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
  type FileObservation,
  type ProjectManifest,
  type Tag,
  type TagGroup,
} from '../lib/metadata.js';
import {
  PROJECT_CONFIG_DIRECTORY,
  INDEX_FILES,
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
  validatePathSegment,
  validateRelativePath,
} from '../lib/project-path.js';

/** 项目清单在项目根内的固定相对位置。 */
const MANIFEST_RELATIVE_PATH = `${PROJECT_CONFIG_DIRECTORY}/${PROJECT_MANIFEST_FILE}`;

/** 配置目录相对项目根的前缀。 */
const CONFIG_PREFIX = PROJECT_CONFIG_DIRECTORY;

/** 数据目录相对项目根的前缀。 */
const DATA_PREFIX = `${PROJECT_DATA_DIRECTORY}/`;

/** 限制同时刷盘的独立文档数量，终止时只需等待已开始的文件。 */
const ADOPTION_CONCURRENCY = 4;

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

/** 以图搜图只在固定目录保存 256 个有版本前缀的二进制分片。 */
const IMAGE_DIRECTORY = 'image-search';
const IMAGE_PATH = `${PROJECT_CONFIG_DIRECTORY}/${IMAGE_DIRECTORY}`;
// 只识别规范的正整数版本（最多六位）和两位小写十六进制分片号。
const PART_PATTERN = /^v([1-9][0-9]{0,5})-([0-9a-f]{2})\.bin$/;
// 限制异常分片的内存开销，正常万张图库每片平均不足半兆。
export const IMAGE_PART_LIMIT = 8 * 1024 * 1024;

/** 配置目录下的缩略图缓存子目录名。 */
const THUMBNAILS_DIRECTORY = 'thumbnails';

/** 缩略图缓存目录相对项目根的位置。 */
const THUMBNAILS_RELATIVE_DIRECTORY = `${PROJECT_CONFIG_DIRECTORY}/${THUMBNAILS_DIRECTORY}`;

/** 缩略图缓存文件名：小写文件标识（UUID）加 `.png`。 */
const THUMBNAIL_FILE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/;

/** 非负十进制整数字符串：用于原件大小观察值与恢复记录指纹。 */
const NON_NEGATIVE_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]*)$/;

/** 用户指定的新文件名中禁止出现的字符（Windows 不允许，统一拒绝）。 */
const FORBIDDEN_NAME_CHARACTER_PATTERN = /[<>"|?*]/;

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
  /** 原件目录下真实存在的全部子目录（相对原件根、已排序）；只读派生，不写入清单。 */
  directories?: string[];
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
  tags?: readonly string[];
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

/** 重命名原件的选项：调用者所见文件修订与时间来源。 */
export interface RenameFileOptions {
  /** 调用方看到的文件修订号；与当前文档不一致时拒绝，要求重新加载。 */
  expectedRevision: number;
  /** 业务更新时间来源，缺省取系统时间。 */
  now?: Date;
}

/** 永久删除原件的选项：调用者所见文件修订。 */
export interface DeleteFileOptions {
  /** 调用方看到的文件修订号；与当前文档不一致时拒绝，要求重新加载。 */
  expectedRevision: number;
}

/** 原件重命名结果；名称与当前完全相同时 changed 为 false。 */
export interface RenameFileResult {
  file: FileMetadata;
  changed: boolean;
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
  /** 具名文档删除后仍需从原文核验文件身份和旧摘要。 */
  oldContent?: string;
  relativePath: string;
  oldSha256: string | null;
  newSha256: string | null;
  content: string | null;
}

/**
 * 恢复记录中与 JSON 目标同一提交决定的磁盘操作：
 * 上传、原件移动、改名、永久删除或缩略图缓存清理；fileId 用于与受管文件文档交叉核对。
 */
type RecoveryDiskOperation =
  | {
      kind: 'rename-original' | 'move-original' | 'upload-original';
      fileId: string;
      from: string;
      to: string;
      sizeBytes: string;
      modifiedAt: string;
    }
  | {
      kind: 'delete-original';
      fileId: string;
      path: string;
      sizeBytes: string;
      modifiedAt: string;
    }
  | {
      kind: 'delete-thumbnail';
      fileId: string;
      path: string;
    };

/** 持久化的多目标提交决定。 */
interface RecoveryRecord {
  formatVersion: number;
  operationId: string;
  projectId: string;
  createdAt: string;
  targets: RecoveryTarget[];
  /** 需要与 JSON 目标一起重放的磁盘操作；旧记录没有该字段时视为空数组。 */
  diskOperations?: RecoveryDiskOperation[];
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

/** 文件系统常见单段上限，兼顾 UTF-8 字节数与 Windows 文件名长度。 */
const MAX_DOC_NAME_BYTES = 255;

/** 独立标记目录冲突，原目录移走后仍可识别该文档。 */
const DIRECTORY_CONFLICT_PREFIX = '.tag-haven-dir-';

/** 超长名称和保留名使用文件标识，目录冲突另加专用前缀。 */
function uuidDocPath(fileId: string, relativePath: string, prefix = ''): string {
  const parent = getRelativeParentDirectory(relativePath);
  return DATA_PREFIX + (parent ? parent + '/' : '') + prefix + fileId + '.json';
}

/** 保留完整扩展名，避开回退名称和启动时清理的临时文件。 */
function dataDocRelativePathFor(fileId: string, relativePath: string): string {
  const name = path.posix.basename(relativePath) + '.json';
  const lower = name.toLowerCase();
  if (Buffer.byteLength(name) > MAX_DOC_NAME_BYTES || isTempFileName(lower) ||
      UUID_JSON_FILE_PATTERN.test(lower) || lower.startsWith(DIRECTORY_CONFLICT_PREFIX)) {
    return uuidDocPath(fileId, relativePath);
  }
  return DATA_PREFIX + relativePath + '.json';
}

/** 读取与恢复只接受按原件名计算的路径或专用的目录冲突路径。 */
function matchesDocPath(target: string, fileId: string, relativePath: string): boolean {
  return target === dataDocRelativePathFor(fileId, relativePath) ||
    target === uuidDocPath(fileId, relativePath, DIRECTORY_CONFLICT_PREFIX);
}

/** 文档换位先写后删。仅大小写不同且指向同一路径时原子替换即可。 */
function planDocument(file: FileMetadata, destination: string, previous?: DocRecord): {
  record: DocRecord;
  targets: RecoveryTarget[];
} {
  const content = serializeFileMetadata(file);
  const moved = previous !== undefined &&
    normalizeComparablePath(previous.docRelativePath) !== normalizeComparablePath(destination);
  const digest = sha256Hex(content);
  const targets: RecoveryTarget[] = [{
    relativePath: destination,
    oldSha256: moved ? null : previous?.digest ?? null,
    newSha256: digest,
    content,
  }];
  if (moved) {
    targets.push({
      relativePath: previous.docRelativePath,
      oldSha256: previous.digest,
      newSha256: null,
      content: null,
    });
  }
  return { record: { file, docRelativePath: destination, digest }, targets };
}

/** 校验用户给出的新文件名：必须是单个合法路径段，并拒绝跨平台不可用的写法。 */
function validateOriginalName(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ProjectFilesError('INVALID_INPUT', '文件名称必须为非空字符串');
  }
  if (value !== value.trim() || value.endsWith('.')) {
    throw new ProjectFilesError('INVALID_INPUT', '文件名称不能以空白开头或结尾，也不能以点结尾');
  }
  if (FORBIDDEN_NAME_CHARACTER_PATTERN.test(value)) {
    throw new ProjectFilesError('INVALID_INPUT', '文件名称不能包含 < > " | ? * 等字符');
  }
  try {
    return validatePathSegment(value);
  } catch (error) {
    if (error instanceof ProjectPathError) {
      throw new ProjectFilesError('INVALID_INPUT', `文件名称不合法：${error.message}`);
    }
    throw error;
  }
}

/** 上传暂存名由服务生成，重放时只允许同一文件的暂存路径。 */
function uploadPath(id: string): string {
  return `${RECOVERY_RELATIVE_DIRECTORY}/${PROJECT_TEMP_FILE_PREFIX}${id}.json`;
}

/** 计算指定文件在配置目录下的缩略图缓存路径（相对项目根）。 */
function thumbnailRelativePath(fileId: string): string {
  return `${THUMBNAILS_RELATIVE_DIRECTORY}/${fileId}.png`;
}

/** 判断相对项目根路径是否为允许清理的缩略图缓存文件。 */
function isAllowedThumbnailPath(relativePath: string): boolean {
  const prefix = `${THUMBNAILS_RELATIVE_DIRECTORY}/`;
  if (!relativePath.startsWith(prefix)) {
    return false;
  }
  return THUMBNAIL_FILE_PATTERN.test(relativePath.slice(prefix.length));
}

/** 判断相对项目根路径是否为原件目录下的合法路径（`files/<relativePath>`）。 */
function isOriginalRootPath(relativePath: string): boolean {
  if (!relativePath.startsWith(`${PROJECT_FILES_DIRECTORY}/`)) {
    return false;
  }
  try {
    validateRelativePath(relativePath);
  } catch {
    return false;
  }
  return true;
}

/** 把原件根相对路径转换为逐文件元数据使用的相对路径（去掉 `files/` 前缀）。 */
function originalRelativePathOf(rootRelativePath: string): string {
  return rootRelativePath.slice(`${PROJECT_FILES_DIRECTORY}/`.length);
}

/** 判断两个根相对路径是否位于同一父目录（用于限制恢复记录里的原件改名不跨目录）。 */
function sameParentDirectory(left: string, right: string): boolean {
  return path.posix.dirname(left) === path.posix.dirname(right);
}

/** 校验恢复记录中的原件大小观察值是否为非负十进制整数字符串。 */
function isRecoverySizeBytes(value: unknown): value is string {
  return typeof value === 'string' && NON_NEGATIVE_DECIMAL_PATTERN.test(value);
}

/**
 * 判断目标路径是否允许写入：只允许项目清单与数据目录下的非临时 JSON 文档。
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
  return baseName !== '.json' && !isTempFileName(baseName.toLowerCase());
}

/**
 * 原子写入：先在目标目录创建独占临时文件并刷盘，再重命名覆盖目标。
 * 临时文件名使用固定前缀与 UUID，崩溃后可在打开时识别清理。
 */
async function atomicWrite(targetAbsPath: string, content: string | Buffer): Promise<void> {
  const directory = path.dirname(targetAbsPath);
  const tempPath = path.join(
    directory,
    `${PROJECT_TEMP_FILE_PREFIX}${randomUUID()}.json`,
  );
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(tempPath, 'wx');
    await handle.writeFile(content);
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

/** 限制同时打开的文件数，按原顺序消费结果。失败时先等同批读取结束再释放项目。 */
async function* readBatches<T>(names: string[], read: (name: string) => Promise<T>): AsyncGenerator<T> {
  const concurrency = 32;
  for (let i = 0; i < names.length; i += concurrency) {
    const results = await Promise.allSettled(names.slice(i, i + concurrency).map(read));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      yield result.value;
    }
  }
}

/**
 * 递归遍历普通目录树：拒绝链接、重解析点（realpath 与期望路径不一致）与特殊文件；
 * 返回相对该目录的文件与子目录路径（`/` 分隔、已排序）。不跟随链接。
 */
async function walkRegularTree(
  baseAbsDirectory: string,
  tree: TreeLabel,
  task?: MaintenanceTask,
  observations?: Map<string, FileObservation>,
): Promise<{ files: string[]; directories: string[] }> {
  const files: string[] = [];
  const directories: string[] = [];
  const visit = async (directoryAbs: string, relativePrefix: string): Promise<void> => {
    const names = (await fs.readdir(directoryAbs)).sort();
    const entries = readBatches(names, async (name) => {
      const entryAbs = path.join(directoryAbs, name);
      const relativePath = relativePrefix === '' ? name : `${relativePrefix}/${name}`;
      const labelPath = `${tree.prefix}/${relativePath}`;
      const stats = await lstatOrNull(entryAbs);
      if (stats === null) return null;
      if (stats.isSymbolicLink()) {
        throw new ProjectFilesError('CONFLICT', `${tree.label}包含链接：${labelPath}`);
      }
      const resolvedEntry = await fs.realpath(entryAbs);
      if (normalizeComparablePath(resolvedEntry) !== normalizeComparablePath(entryAbs)) {
        throw new ProjectFilesError('CONFLICT', `${tree.label}包含链接或重解析点：${labelPath}`);
      }
      return { stats, relativePath, entryAbs, labelPath };
    });
    for await (const entry of entries) {
      task?.checkpoint('scanning', files.length);
      if (!entry) continue;
      const { stats, relativePath, entryAbs, labelPath } = entry;
      if (stats.isDirectory()) {
        // 前一个子树可能耗时很长，进入目录前重新核对本批次预读的路径。
        const current = await fs.lstat(entryAbs);
        if (!current.isDirectory() || current.isSymbolicLink() ||
            normalizeComparablePath(await fs.realpath(entryAbs)) !== normalizeComparablePath(entryAbs)) {
          throw new ProjectFilesError('CONFLICT', `${tree.label}目录已变化：${labelPath}`);
        }
        directories.push(relativePath);
        await visit(entryAbs, relativePath);
      } else if (stats.isFile()) {
        files.push(relativePath);
        observations?.set(relativePath, { sizeBytes: String(stats.size), modifiedAt: stats.mtime.toISOString() });
      } else {
        throw new ProjectFilesError('UNKNOWN_CONTENT', `${tree.label}包含不支持的条目：${labelPath}`);
      }
    }
  };
  task?.checkpoint('scanning', 0);
  await visit(baseAbsDirectory, '');
  task?.checkpoint('scanning', files.length);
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
 * 解析并校验恢复记录中的磁盘操作：路径只能是原件目录下的合法相对路径或固定缩略图缓存，
 * 原件改名同目录且不覆盖，且必须与同一记录中的受管文件文档目标一一关联。
 */
function parseRecoveryDiskOperations(
  value: unknown,
  relativePath: string,
  writtenDocsByFileId: ReadonlyMap<string, readonly FileMetadata[]>,
  deletedDocPathsByFileId: ReadonlyMap<string, readonly string[]>,
): RecoveryDiskOperation[] {
  if (value === undefined) {
    return [];
  }
  const fail = (detail: string): never => {
    throw new ProjectFilesError('RECOVERY_INVALID', `恢复记录不合法（${relativePath}）：${detail}`);
  };
  if (!Array.isArray(value)) {
    return fail('diskOperations 必须为数组');
  }
  const operations: RecoveryDiskOperation[] = [];
  const seenPaths = new Set<string>();
  const claimPath = (pathValue: string): void => {
    if (seenPaths.has(pathValue)) {
      fail(`磁盘操作路径重复：${pathValue}`);
    }
    seenPaths.add(pathValue);
  };
  for (const rawOperation of value) {
    if (!isPlainObject(rawOperation)) {
      return fail('磁盘操作必须为对象');
    }
    const fileId = rawOperation.fileId;
    if (typeof fileId !== 'string' || !LOWER_UUID_PATTERN.test(fileId)) {
      return fail('磁盘操作的 fileId 必须为小写 UUID');
    }
    const kind = rawOperation.kind;
    if (kind === 'rename-original' || kind === 'move-original' || kind === 'upload-original') {
      for (const key of Object.keys(rawOperation)) {
        if (!['kind', 'fileId', 'from', 'to', 'sizeBytes', 'modifiedAt'].includes(key)) {
          return fail(`磁盘操作包含未知字段 ${key}`);
        }
      }
      const from = rawOperation.from;
      const to = rawOperation.to;
      if (typeof from !== 'string' || (kind === 'upload-original'
        ? from !== uploadPath(fileId) : !isOriginalRootPath(from))) {
        return fail('原件改名来源路径不在允许范围');
      }
      if (typeof to !== 'string' || !isOriginalRootPath(to)) {
        return fail('原件改名目标路径不在允许范围');
      }
      if (from === to) {
        return fail('原件改名的来源与目标不能相同');
      }
      if (kind === 'rename-original' && !sameParentDirectory(from, to)) {
        return fail('原件改名只允许在同一目录内进行');
      }
      const removed = deletedDocPathsByFileId.get(fileId) ?? [];
      if (kind === 'move-original' && (
        sameParentDirectory(from, to) || path.posix.basename(from) !== path.posix.basename(to) ||
        removed.length !== 1 || !matchesDocPath(removed[0]!, fileId, originalRelativePathOf(from))
      )) return fail('移动必须保留原名并清理同一标识的旧镜像');
      if (kind === 'rename-original' && removed.length > 0 &&
          (removed.length !== 1 || !matchesDocPath(removed[0]!, fileId, originalRelativePathOf(from)))) {
        return fail('改名必须清理同一标识的旧镜像');
      }
      if (kind === 'upload-original' && removed.length) return fail('上传不能删除旧镜像');
      const sizeBytes = rawOperation.sizeBytes;
      const modifiedAt = rawOperation.modifiedAt;
      if (
        !isRecoverySizeBytes(sizeBytes) ||
        typeof modifiedAt !== 'string' ||
        !isValidRecoveryTimestamp(modifiedAt)
      ) {
        return fail('原件改名的观察值不合法');
      }
      const writtenDocs = writtenDocsByFileId.get(fileId) ?? [];
      const toRelativePath = originalRelativePathOf(to);
      if (writtenDocs.length !== 1 || writtenDocs[0]?.relativePath !== toRelativePath) {
        return fail('原件改名未与同一记录中的文件元数据目标关联');
      }
      claimPath(from);
      claimPath(to);
      operations.push({ kind, fileId, from, to, sizeBytes, modifiedAt });
    } else if (kind === 'delete-original') {
      for (const key of Object.keys(rawOperation)) {
        if (!['kind', 'fileId', 'path', 'sizeBytes', 'modifiedAt'].includes(key)) {
          return fail(`磁盘操作包含未知字段 ${key}`);
        }
      }
      const targetPath = rawOperation.path;
      if (typeof targetPath !== 'string' || !isOriginalRootPath(targetPath)) {
        return fail('原件删除路径不在允许范围');
      }
      const sizeBytes = rawOperation.sizeBytes;
      const modifiedAt = rawOperation.modifiedAt;
      if (
        !isRecoverySizeBytes(sizeBytes) ||
        typeof modifiedAt !== 'string' ||
        !isValidRecoveryTimestamp(modifiedAt)
      ) {
        return fail('原件删除的观察值不合法');
      }
      const deletedPaths = deletedDocPathsByFileId.get(fileId) ?? [];
      if (writtenDocsByFileId.has(fileId) || deletedPaths.length !== 1 ||
          !matchesDocPath(deletedPaths[0]!, fileId, originalRelativePathOf(targetPath))) {
        return fail('原件删除未与同一记录中的文件元数据删除目标关联');
      }
      claimPath(targetPath);
      operations.push({ kind, fileId, path: targetPath, sizeBytes, modifiedAt });
    } else if (kind === 'delete-thumbnail') {
      for (const key of Object.keys(rawOperation)) {
        if (!['kind', 'fileId', 'path'].includes(key)) {
          return fail(`磁盘操作包含未知字段 ${key}`);
        }
      }
      const targetPath = rawOperation.path;
      if (
        typeof targetPath !== 'string' ||
        !isAllowedThumbnailPath(targetPath) ||
        targetPath !== thumbnailRelativePath(fileId)
      ) {
        return fail('缩略图清理路径不在允许范围');
      }
      const deletedPaths = deletedDocPathsByFileId.get(fileId) ?? [];
      if (deletedPaths.length === 0) {
        return fail('缩略图清理未与同一记录中的文件元数据删除目标关联');
      }
      claimPath(targetPath);
      operations.push({ kind, fileId, path: targetPath });
    } else {
      return fail('磁盘操作类型不受支持');
    }
  }

  const kindsByFileId = new Map<string, Set<string>>();
  for (const operation of operations) {
    const kinds = kindsByFileId.get(operation.fileId) ?? new Set<string>();
    if (kinds.has(operation.kind)) {
      return fail('同一文件的磁盘操作类型重复');
    }
    kinds.add(operation.kind);
    kindsByFileId.set(operation.fileId, kinds);
  }
  for (const kinds of kindsByFileId.values()) {
    if (kinds.size > 1 && !(kinds.size === 2 && kinds.has('delete-original') && kinds.has('delete-thumbnail'))) {
      return fail('同一文件不能同时执行多种原件操作');
    }
    if (kinds.has('delete-thumbnail') && !kinds.has('delete-original')) {
      return fail('缩略图清理必须与原件删除配对');
    }
  }
  return operations;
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
  const allowedKeys = new Set([
    'formatVersion',
    'operationId',
    'projectId',
    'createdAt',
    'targets',
    'diskOperations',
  ]);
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

  const targetKeys = new Set(['relativePath', 'oldSha256', 'newSha256', 'content', 'oldContent']);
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
    const oldContent = rawTarget.oldContent;
    if (oldContent !== undefined) {
      if (content !== null || typeof oldContent !== 'string' || sha256Hex(oldContent) !== oldSha256) {
        return fail('删除目标的原文与旧摘要不一致');
      }
      targets.push({ relativePath: targetPath, oldSha256, newSha256, content, oldContent });
    } else {
      targets.push({ relativePath: targetPath, oldSha256, newSha256, content });
    }
  }

  const manifestForDocs = effectiveManifest ?? currentManifest;
  const writtenDocsByFileId = new Map<string, FileMetadata[]>();
  const deletedDocPathsByFileId = new Map<string, string[]>();
  for (const target of targets) {
    if (!target.relativePath.startsWith(DATA_PREFIX)) {
      continue;
    }
    const text = target.content ?? target.oldContent;
    if (text === undefined) return fail('删除目标缺少原文');
    let file: FileMetadata;
    try {
      file = deserializeFileMetadata(text);
    } catch {
      return fail(`文档目标内容不合法：${target.relativePath}`);
    }
    if (!matchesDocPath(target.relativePath, file.fileId, file.relativePath)) {
      return fail(`文档目标与文件路径或标识不一致：${target.relativePath}`);
    }
    const targetFileId = file.fileId;
    if (target.content === null) {
      if (file.projectId !== projectId) return fail('删除目标的项目标识不一致');
      const paths = deletedDocPathsByFileId.get(targetFileId) ?? [];
      paths.push(target.relativePath);
      deletedDocPathsByFileId.set(targetFileId, paths);
      continue;
    }
    const referenceIssues = validateFileReferences(file, manifestForDocs);
    if (referenceIssues.length > 0) {
      return fail(`文档目标的引用不一致：${target.relativePath}`);
    }
    const writtenDocs = writtenDocsByFileId.get(targetFileId) ?? [];
    writtenDocs.push(file);
    writtenDocsByFileId.set(targetFileId, writtenDocs);
  }

  const diskOperations = parseRecoveryDiskOperations(
    raw.diskOperations,
    relativePath,
    writtenDocsByFileId,
    deletedDocPathsByFileId,
  );
  return {
    formatVersion: RECOVERY_RECORD_FORMAT_VERSION,
    operationId,
    projectId,
    createdAt,
    targets,
    ...(diskOperations.length > 0 ? { diskOperations } : {}),
  };
}

/**
 * 项目目录访问入口：打开项目后提供只读快照、显式纳管、元数据提交与关闭。
 * 同一规范化根路径在当前进程内只能打开一次；本机跨进程通过系统通信端点排他。
 */
export class ProjectFiles {
  /** 当前进程内已打开的项目根（规范化、可比较形式）。 */
  private static readonly openRoots = new Set<string>();

  /** 项目根的真实绝对路径；只在本模块内部使用，不对外返回。 */
  private readonly rootPath: string;

  /** 仅占用名称，不接收业务数据。进程退出时系统自动释放。 */
  private lock?: Server;

  /** 当前清单（规范化）。 */
  private manifest: ProjectManifest | null = null;

  /** 清单文件磁盘原始内容的摘要，用于提交时判断外部修改。 */
  private manifestDigest = '';

  /** 目录层串行操作的序号。 */
  private snapshotEpoch = 0;

  /** 供串行项目服务判断检索副本是否仍有效。 */
  get epoch(): number {
    return this.snapshotEpoch;
  }

  /** 以文件标识为键的逐文件文档与磁盘摘要。 */
  private docs = new Map<string, DocRecord>();

  /** 缺少原件的文档标识（已排序）。 */
  private missingIds = new Set<string>();

  /** 最近一次完整扫描的实际属性，仅用于工作台展示和缩图失效判断。 */
  private observations = new Map<string, FileObservation>();

  /** 观察值变化时不沿用旧摘要，不修改逐文件文档。 */
  observedFile(file: FileMetadata): FileObservation | undefined {
    const actual = this.observations.get(file.relativePath);
    const saved = file.observation;
    if (!actual || (actual.sizeBytes === saved?.sizeBytes && actual.modifiedAt === saved.modifiedAt)) {
      return saved;
    }
    return { ...actual };
  }

  /** 原件目录下真实存在的子目录（相对路径、已排序），用于空间视图。 */
  private directories: string[] = [];
  /** 按卷的路径比较规则批量核对镜像目录，避免每次赋标都遍历目录树。 */
  private directoryKeys = new Set<string>();

  private setDirectories(directories: string[]): void {
    this.directories = directories;
    this.directoryKeys = new Set(directories.map(normalizeComparablePath));
  }
  /** 首次拖放前确认项目卷支持独占发布，避免不支持硬链接的卷留下无法重放的记录。 */
  private linksChecked = false;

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
  static async open(root: string, expectedProjectId?: string): Promise<ProjectFiles> {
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
      // 后台保存先核对身份，不能恢复或修改同一路径下的另一个项目。
      if (expectedProjectId && (await instance.readManifestRaw()).manifest.projectId !== expectedProjectId) {
        throw new ProjectFilesError('CONFLICT', '常驻项目已被替换，请重新授权');
      }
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

  /** 单文件操作仅复制目标文档，保留预览服务需要的项目归属与缺失信息。 */
  snapshotForFile(fileId: string): ProjectSnapshot {
    this.assertAccepting();
    const record = this.docs.get(fileId);
    return {
      manifest: structuredClone(this.requireManifest()),
      files: record ? [structuredClone(record.file)] : [],
      missingIds: this.missingIds.has(fileId) ? [fileId] : [],
    };
  }

  /** 插件仅需要当前项目和已扫描的目录，不复制文件与标签。 */
  captureContext() {
    this.assertAccepting();
    const { projectId, name } = this.requireManifest();
    return { projectId, name, directories: ['', ...this.directories] };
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
  async refresh(task?: MaintenanceTask): Promise<ProjectSnapshot> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      await this.refreshOriginalState(task);
      return this.buildSnapshot();
    });
  }

  /**
   * 重新扫描原件目录下的真实目录（含空目录、排除已删除目录）并返回最新快照。
   * 只刷新空间视图所需的目录列表，不改变缺失标记与关系投影。
   */
  async scanDirectories(): Promise<ProjectSnapshot> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      const tree = await this.scanOriginalTree();
      this.setDirectories(tree.directories);
      return this.buildSnapshot();
    });
  }

  /**
   * 确保原件目录下的一个相对目录存在（逐级创建并安全核对），返回最新快照。
   * 只创建真实目录，不写清单、不改变受管文件；空目录对空间视图立即可见。
   */
  async createSpace(relativePath: string): Promise<ProjectSnapshot> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      this.requireManifest();
      const directoryPath = validateInputRelativePath(relativePath, '目录路径');
      await this.ensureDirectoryChain(`${PROJECT_FILES_DIRECTORY}/${directoryPath}`);
      const tree = await this.scanOriginalTree();
      this.setDirectories(tree.directories);
      return this.buildSnapshot();
    });
  }

  /**
   * 扫描原件与文档的差异候选：未纳管的新原件与缺少原件的文档标识。
   * 只列出候选，不自动创建或删除任何文档。
   */
  async scanCandidates(task?: MaintenanceTask): Promise<ProjectCandidates> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      const tree = await this.scanOriginalTree(task);
      const claimedPaths = new Set<string>();
      for (const record of this.docs.values()) {
        claimedPaths.add(record.file.relativePath);
      }
      const newPaths = [...tree.files].filter((relativePath) => !claimedPaths.has(relativePath)).sort();
      this.missingIds = new Set(computeMissingIds(this.docs, tree.files));
      this.setDirectories(tree.directories);
      return { newPaths, missingIds: [...this.missingIds] };
    });
  }

  /**
   * 显式确认纳管一个原件：生成新文件标识与空标签（或指定标签名）的逐文件文档，
   * 记录原件大小与修改时间观察值。未确认、原件不存在、已被占用或标签非法时拒绝。
   */
  async adoptFile(relativePath: string, options: AdoptFileOptions): Promise<FileMetadata> {
    const adopted = await this.adoptFiles([relativePath], options);
    const first = adopted[0];
    if (first === undefined) {
      throw new ProjectFilesError('INVALID_INPUT', '纳管路径必须为非空数组');
    }
    return first;
  }

  /**
   * 显式确认整批纳管原件：先校验全部路径与占用情况，有任务时逐文件原子提交，否则按整批提交。
   * 任一原件不存在、已被占用、路径非法或重复时整批拒绝，不产生部分文档；
   * 所有文档使用同一时间戳与观察值来源。返回按请求顺序排列的新文档。
   */
  async adoptFiles(
    relativePaths: readonly string[],
    options: AdoptFileOptions,
    task?: MaintenanceTask,
  ): Promise<FileMetadata[]> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      if (!isPlainObject(options)) {
        throw new ProjectFilesError('INVALID_INPUT', '纳管选项必须为对象');
      }
      for (const key of Object.keys(options)) {
        if (key !== 'confirm' && key !== 'tags' && key !== 'now') {
          throw new ProjectFilesError('INVALID_INPUT', `纳管选项包含未知字段：${key}`);
        }
      }
      if (options.confirm !== true) {
        throw new ProjectFilesError(
          'CONFIRMATION_REQUIRED',
          '纳管原文件需要显式确认（confirm: true）',
        );
      }
      if (!Array.isArray(relativePaths) || relativePaths.length === 0) {
        throw new ProjectFilesError('INVALID_INPUT', '纳管路径必须为非空数组');
      }
      const manifest = this.requireManifest();
      const tree = await this.scanOriginalTree(task);
      const seenPaths = new Set<string>();
      const claimedPaths = new Set([...this.docs.values()].map((record) => record.file.relativePath));
      const prepared: Array<{ relativePath: string; stats: import('node:fs').Stats }> = [];
      for (const rawPath of relativePaths) {
        task?.checkpoint('checking', prepared.length, relativePaths.length);
        const originalRelativePath = validateInputRelativePath(rawPath, '原件路径');
        if (seenPaths.has(originalRelativePath)) {
          throw new ProjectFilesError(
            'INVALID_INPUT',
            `纳管路径重复：files/${originalRelativePath}`,
          );
        }
        seenPaths.add(originalRelativePath);
        if (!tree.files.has(originalRelativePath)) {
          throw new ProjectFilesError('NOT_FOUND', `原件不存在：files/${originalRelativePath}`);
        }
        if (claimedPaths.has(originalRelativePath)) {
          throw new ProjectFilesError('CONFLICT', `原件已被已有文档占用：files/${originalRelativePath}`);
        }
        const stats = await this.statOriginal(originalRelativePath);
        prepared.push({ relativePath: originalRelativePath, stats });
      }

      const nowText = readDateOption(options.now, () => new Date());
      const files: FileMetadata[] = prepared.map(({ relativePath, stats }) =>
        parseFileInput(
          {
            formatVersion: METADATA_FORMAT_VERSION,
            projectId: manifest.projectId,
            revision: 1,
            createdAt: nowText,
            updatedAt: nowText,
            fileId: randomUUID(),
            relativePath,
            tags: options.tags === undefined ? [] : options.tags,
            observation: {
              sizeBytes: String(stats.size),
              modifiedAt: stats.mtime.toISOString(),
            },
          },
          '纳管后的逐文件元数据',
        ),
      );
      task?.checkpoint('checking', prepared.length, relativePaths.length);
      this.setDirectories(tree.directories);
      if (task) {
        await this.commitAdoptions(files, task);
        return files.filter((file) => this.docs.has(file.fileId)).map((file) => structuredClone(file));
      }
      await this.commitInternal({ files });
      return files.map((file) => structuredClone(file));
    });
  }

  /** 只接受项目内已有目录和单段文件名，拒绝覆盖缺失原件的保留路径。 */
  private async transferTarget(directory: string, name: string, sourceDevice?: number): Promise<string> {
    if (directory !== '') {
      validateInputRelativePath(directory, '目标目录');
      if (!this.directories.includes(directory)) throw new ProjectFilesError('NOT_FOUND', '目标目录不存在');
    }
    const relative = directory ? `${directory}/${name}` : name;
    const target = `${PROJECT_FILES_DIRECTORY}/${relative}`;
    const parent = path.posix.dirname(target);
    const parentStats = await this.inspectChain(parent) === 'exists'
      ? await fs.lstat(this.absolutePath(parent)) : null;
    if (!parentStats?.isDirectory()) {
      throw new ProjectFilesError('NOT_FOUND', '目标目录不存在');
    }
    const key = normalizeComparablePath(this.absolutePath(target));
    if (await this.inspectChain(target) === 'exists' || [...this.docs.values()].some(({ file }) =>
      normalizeComparablePath(this.absolutePath(`${PROJECT_FILES_DIRECTORY}/${file.relativePath}`)) === key)) {
      throw new ProjectFilesError('CONFLICT', `目标名称已存在，拒绝覆盖：${relative}`);
    }
    const recovery = this.absolutePath(RECOVERY_RELATIVE_DIRECTORY);
    await this.inspectChain(RECOVERY_RELATIVE_DIRECTORY);
    if (parentStats.dev !== (sourceDevice ?? (await fs.lstat(recovery)).dev)) {
      throw new ProjectFilesError('CONFLICT', '拖放要求来源和目标位于同一文件系统');
    }
    if (!this.linksChecked) {
      const probe = this.absolutePath(uploadPath(randomUUID()));
      await this.assertManifestUnchanged();
      try {
        await fs.link(this.absolutePath(MANIFEST_RELATIVE_PATH), probe);
      } catch (cause) {
        throw new ProjectFilesError('CONFLICT', '项目目录无法创建硬链接，不能安全拖入或移动文件', { cause });
      }
      await fs.unlink(probe);
      this.linksChecked = true;
    }
    return relative;
  }

  /** 在同一提交中移动原件、创建新镜像并清理旧镜像。 */
  moveFile(id: string, directory: string, revision: number): Promise<RenameFileResult> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      const current = this.docs.get(id)?.file;
      if (!current) throw new ProjectFilesError('NOT_FOUND', '文件不存在');
      if (revision !== current.revision) throw new ProjectFilesError('CONFLICT', '文件修订已变化，请刷新后再试');
      const stats = await this.statOriginal(current.relativePath);
      if (getRelativeParentDirectory(current.relativePath) === directory) {
        return { file: structuredClone(current), changed: false };
      }
      const relativePath = await this.transferTarget(directory, path.posix.basename(current.relativePath), stats.dev);
      const observation = { sizeBytes: String(stats.size), modifiedAt: stats.mtime.toISOString() };
      const file = { ...current, relativePath, observation, revision: revision + 1, updatedAt: new Date().toISOString() };
      await this.commitInternal({ files: [file] }, [{
        kind: 'move-original', fileId: id, from: `${PROJECT_FILES_DIRECTORY}/${current.relativePath}`,
        to: `${PROJECT_FILES_DIRECTORY}/${relativePath}`, ...observation,
      }]);
      return { file: structuredClone(file), changed: true };
    });
  }

  /** 流式写入暂存文件，完整落盘后才提交原件与逐文件文档。 */
  uploadFile(
    directory: string,
    name: string,
    stream: AsyncIterable<Uint8Array>,
    size: number,
    metadata?: Pick<FileMetadata, 'tags' | 'note'>,
  ): Promise<RenameFileResult> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      const relativePath = await this.transferTarget(directory, validateOriginalName(name));
      const fileId = randomUUID();
      const from = uploadPath(fileId);
      await this.inspectChain(from);
      const temp = this.absolutePath(from);
      const handle = await fs.open(temp, 'wx');
      try {
        let stats;
        try {
          await handle.writeFile(stream);
          await handle.sync();
          stats = await handle.stat();
        } finally {
          await handle.close();
        }
        if (stats.size !== size) throw new ProjectFilesError('INVALID_INPUT', '上传文件大小不一致');
        await syncDirectoryBestEffort(path.dirname(temp));
        const now = new Date().toISOString();
        const observation = { sizeBytes: String(size), modifiedAt: stats.mtime.toISOString() };
        const file = parseFileInput({
          formatVersion: METADATA_FORMAT_VERSION, projectId: this.requireManifest().projectId,
          fileId, revision: 1, relativePath, tags: [], ...metadata, createdAt: now, updatedAt: now, observation,
        }, '拖入文件元数据');
        await this.commitInternal({ files: [file] }, [{
          kind: 'upload-original', fileId, from, to: `${PROJECT_FILES_DIRECTORY}/${relativePath}`, ...observation,
        }]);
        return { file, changed: true };
      } finally {
        if (!this.unusable) await fs.rm(temp, { force: true });
      }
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
      const originals = (await this.scanOriginalTree()).files;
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
        tags: [...existing.tags],
        observation: {
          sizeBytes: String(stats.size),
          modifiedAt: stats.mtime.toISOString(),
        },
      };
      if (existing.source !== undefined) {
        nextFile.source = { ...existing.source };
      }
      if (existing.note !== undefined) {
        nextFile.note = existing.note;
      }
      const parsed = parseFileInput(nextFile, '重新绑定后的逐文件元数据');
      await this.commitInternal({ files: [parsed] });
      return structuredClone(parsed);
    });
  }

  /**
   * 在项目原件目录内重命名原件：保留文件标识、标签、备注与来源，只修改文件名、修订与观察值。
   * 要求调用者文件修订与当前一致、旧原件是普通非链接文件、新名称合法且未被占用；
   * 改名与逐文件元数据更新作为同一提交决定持久化到恢复记录，中断后重新打开可继续重放。
   * 名称与当前相对路径完全相同时不写盘、不推进修订。
   */
  async renameFile(
    fileIdRaw: string,
    name: string,
    options: RenameFileOptions,
  ): Promise<RenameFileResult> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      if (!isPlainObject(options)) {
        throw new ProjectFilesError('INVALID_INPUT', '重命名选项必须为对象');
      }
      for (const key of Object.keys(options)) {
        if (key !== 'expectedRevision' && key !== 'now') {
          throw new ProjectFilesError('INVALID_INPUT', `重命名选项包含未知字段：${key}`);
        }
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
      const newName = validateOriginalName(name);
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
      const parentDirectory = getRelativeParentDirectory(existing.relativePath);
      const nextRelativePath =
        parentDirectory === '' ? newName : `${parentDirectory}/${newName}`;
      if (nextRelativePath === existing.relativePath) {
        return { file: structuredClone(existing), changed: false };
      }
      for (const other of this.docs.values()) {
        if (other.file.fileId === fileId) {
          continue;
        }
        if (other.file.relativePath === nextRelativePath) {
          throw new ProjectFilesError(
            'CONFLICT',
            `目标名称已被其他文件占用：files/${nextRelativePath}`,
          );
        }
      }
      await this.assertManifestUnchanged();
      const oldRootRelativePath = `${PROJECT_FILES_DIRECTORY}/${existing.relativePath}`;
      const newRootRelativePath = `${PROJECT_FILES_DIRECTORY}/${nextRelativePath}`;
      const oldStats = await this.statOriginal(existing.relativePath);
      const oldAbs = this.absolutePath(oldRootRelativePath);
      const newAbs = this.absolutePath(newRootRelativePath);
      const targetState = await this.inspectChain(newRootRelativePath);
      if (targetState === 'exists') {
        // 仅允许 Windows 等大小写不敏感卷上指向同一原件的仅大小写改名；其他情况拒绝覆盖。
        const sameComparable =
          normalizeComparablePath(oldAbs) === normalizeComparablePath(newAbs);
        if (!sameComparable) {
          throw new ProjectFilesError(
            'CONFLICT',
            `目标名称已存在，拒绝覆盖：files/${nextRelativePath}`,
          );
        }
        const [oldIdentity, newIdentity] = await Promise.all([
          fs.lstat(oldAbs),
          fs.lstat(newAbs),
        ]);
        if (
          oldIdentity.isSymbolicLink() ||
          newIdentity.isSymbolicLink() ||
          !oldIdentity.isFile() ||
          !newIdentity.isFile() ||
          oldIdentity.ino !== newIdentity.ino ||
          oldIdentity.dev !== newIdentity.dev
        ) {
          throw new ProjectFilesError(
            'CONFLICT',
            `目标名称已存在，拒绝覆盖：files/${nextRelativePath}`,
          );
        }
      }

      const nowText = readDateOption(options.now, () => new Date());
      const nextFileInput: FileMetadata = {
        formatVersion: existing.formatVersion,
        projectId: existing.projectId,
        revision: existing.revision + 1,
        createdAt: existing.createdAt,
        updatedAt: nowText,
        fileId: existing.fileId,
        relativePath: nextRelativePath,
        tags: [...existing.tags],
        observation: {
          sizeBytes: String(oldStats.size),
          modifiedAt: oldStats.mtime.toISOString(),
        },
      };
      if (existing.source !== undefined) {
        nextFileInput.source = { ...existing.source };
      }
      if (existing.note !== undefined) {
        nextFileInput.note = existing.note;
      }
      const nextFile = parseFileInput(nextFileInput, '重命名后的逐文件元数据');
      const { targets, record: updated } = planDocument(nextFile, this.documentPath(nextFile), record);
      const diskOperations: RecoveryDiskOperation[] = [
        {
          kind: 'rename-original',
          fileId,
          from: oldRootRelativePath,
          to: newRootRelativePath,
          sizeBytes: String(oldStats.size),
          modifiedAt: oldStats.mtime.toISOString(),
        },
      ];
      this.validateTargets(targets);
      await this.preflightTargets(targets);
      await this.publishTargets(targets, diskOperations);
      this.docs.set(fileId, updated);
      await this.refreshOriginalState();
      return { file: structuredClone(nextFile), changed: true };
    });
  }

  /**
   * 永久删除原件、逐文件文档与缩略图缓存：只在原件在线时允许，缺失原件时拒绝并保留元数据。
   * 要求调用者文件修订与当前一致；原件或缩略图路径出现链接、非普通文件时拒绝。
   * 原件删除、缩略图清理与文档删除作为同一提交决定持久化到恢复记录，失败后重新打开可重放。
   * 返回被删除文件的元数据（不含绝对路径）。
   */
  async deleteFile(fileIdRaw: string, options: DeleteFileOptions): Promise<FileMetadata> {
    this.assertAccepting();
    return this.exclusive(async () => {
      this.assertUsable();
      if (!isPlainObject(options)) {
        throw new ProjectFilesError('INVALID_INPUT', '删除选项必须为对象');
      }
      for (const key of Object.keys(options)) {
        if (key !== 'expectedRevision') {
          throw new ProjectFilesError('INVALID_INPUT', `删除选项包含未知字段：${key}`);
        }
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
      const originalRootRelativePath = `${PROJECT_FILES_DIRECTORY}/${existing.relativePath}`;
      const originalState = await this.inspectChain(originalRootRelativePath);
      if (originalState === 'missing') {
        throw new ProjectFilesError(
          'NOT_FOUND',
          `原件不存在，无法永久删除：files/${existing.relativePath}`,
        );
      }
      const originalStats = await fs.lstat(this.absolutePath(originalRootRelativePath));
      if (originalStats.isSymbolicLink() || !originalStats.isFile()) {
        throw new ProjectFilesError(
          'CONFLICT',
          `原件路径不是普通文件：files/${existing.relativePath}`,
        );
      }
      const thumbnailPath = thumbnailRelativePath(fileId);
      const thumbnailState = await this.inspectChain(thumbnailPath);
      let hasThumbnail = false;
      if (thumbnailState === 'exists') {
        const thumbnailStats = await fs.lstat(this.absolutePath(thumbnailPath));
        if (thumbnailStats.isSymbolicLink() || !thumbnailStats.isFile()) {
          throw new ProjectFilesError('CONFLICT', `缩略图路径不是普通文件：${thumbnailPath}`);
        }
        hasThumbnail = true;
      }
      await this.assertManifestUnchanged();

      const diskOperations: RecoveryDiskOperation[] = [
        {
          kind: 'delete-original',
          fileId,
          path: originalRootRelativePath,
          sizeBytes: String(originalStats.size),
          modifiedAt: originalStats.mtime.toISOString(),
        },
      ];
      if (hasThumbnail) {
        diskOperations.push({ kind: 'delete-thumbnail', fileId, path: thumbnailPath });
      }
      const targets: RecoveryTarget[] = [
        {
          relativePath: record.docRelativePath,
          oldSha256: record.digest,
          newSha256: null,
          content: null,
        },
      ];
      this.validateTargets(targets);
      await this.preflightTargets(targets);
      await this.publishTargets(targets, diskOperations);
      this.docs.delete(fileId);
      await this.refreshOriginalState();
      return structuredClone(existing);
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
    const run = this.queue.then(() => {
      // 即使队列操作中途失败，也不能再复用操作前的检索快照。
      this.snapshotEpoch += 1;
      return task();
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run.catch((error: unknown) => {
      if (error instanceof MaintenanceStopped) throw error;
      throw normalizeError(error);
    });
  }

  /** 校验根布局，包括项目独立索引和 SQLite 产生的伴随文件。 */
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
      if (!rootEntries.includes(name) && name !== PROJECT_CONFIG_DIRECTORY) continue;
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
      ...INDEX_FILES,
      PROJECT_MANIFEST_FILE,
      PROJECT_RECOVERY_DIRECTORY,
      PROJECT_LOCK_FILE,
      THUMBNAILS_DIRECTORY,
      IMAGE_DIRECTORY,
    ]);
    for (const name of configEntries) {
      if (INDEX_FILES.includes(name)) {
        const database = path.join(configAbs, name);
        await this.assertFile(database, `${CONFIG_PREFIX}/${name}`, '项目索引');
        if ((await fs.lstat(database)).nlink !== 1) {
          throw new ProjectFilesError('CONFLICT', '项目索引不允许使用硬链接');
        }
      }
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
    await this.assertFile(
      path.join(configAbs, PROJECT_MANIFEST_FILE),
      MANIFEST_RELATIVE_PATH,
      '配置目录',
    );
    if (configEntries.includes(PROJECT_RECOVERY_DIRECTORY)) {
      await this.assertDirectory(path.join(configAbs, PROJECT_RECOVERY_DIRECTORY), RECOVERY_RELATIVE_DIRECTORY, '配置目录');
    }
    if (configEntries.includes(IMAGE_DIRECTORY)) await this.imageInventory();
    if (configEntries.includes(THUMBNAILS_DIRECTORY)) {
      await this.assertDirectory(
        path.join(configAbs, THUMBNAILS_DIRECTORY),
        THUMBNAILS_RELATIVE_DIRECTORY,
        '配置目录',
      );
    }
    if (configEntries.includes(PROJECT_LOCK_FILE)) {
      await this.assertFile(
        path.join(configAbs, PROJECT_LOCK_FILE),
        `${CONFIG_PREFIX}/${PROJECT_LOCK_FILE}`,
        '配置目录',
      );
    }
  }

  /** 每次清理或重开项目后，旧任务的分片请求都失效。 */
  private imageEpoch: string | null = randomUUID();

  /** 先核对整份目录再允许清理，不递归删除，也不接受调用方指定的路径。 */
  async imageInventory(clear = false) {
    this.assertUsable();
    const directory = this.absolutePath(IMAGE_PATH);
    const exists = await this.inspectChain(IMAGE_PATH) === 'exists';
    const parts: string[] = [];
    const versions = new Set<number>();
    const names: string[] = [];
    let bytes = 0;
    if (exists) {
      await this.assertDirectory(directory, IMAGE_PATH, '搜图索引');
      const entries = readBatches(await fs.readdir(directory), async name => {
        const match = PART_PATTERN.exec(name);
        if (!match && !isTempFileName(name)) {
          throw new ProjectFilesError('UNKNOWN_CONTENT', '搜图索引目录包含未知文件，请先移出');
        }
        return { name, match, stats: await this.imagePartStats(name) };
      });
      for await (const { name, match, stats } of entries) {
        if (!stats) continue;
        names.push(name);
        if (match) {
          versions.add(Number(match[1]));
          parts.push(match[2]);
        }
        bytes += stats.size;
      }
    }
    if (clear) {
      this.imageEpoch = null;
      // 保留空目录，标明已主动清理，不再从旧版浏览器缓存导入。
      await this.ensureDirectoryChain(IMAGE_PATH);
      for (const name of names) {
        if (await this.imagePartStats(name)) await fs.unlink(path.join(directory, name));
      }
      versions.clear();
      parts.length = 0;
      bytes = 0;
    }
    // 混用版本也视作不兼容。保留项目可用性，但撤销搜图读写代次，等待明确重建。
    const savedVersions = [...versions].sort((a, b) => a - b);
    if (savedVersions.some(version => version !== IMAGE_INDEX_VERSION)) {
      this.imageEpoch = null;
    } else {
      this.imageEpoch ??= randomUUID();
    }
    return {
      version: IMAGE_INDEX_VERSION,
      versions: savedVersions,
      epoch: this.imageEpoch,
      exists: exists || clear,
      parts: this.imageEpoch ? parts : [],
      bytes,
    };
  }

  /** 读取、替换、移除前均拒绝链接及多重硬链接。 */
  private async imagePartStats(name: string) {
    const relative = `${IMAGE_PATH}/${name}`;
    if (await this.inspectChain(relative) === 'missing') return null;
    const stats = await fs.lstat(this.absolutePath(relative));
    if (!stats.isFile() || stats.nlink !== 1) {
      throw new ProjectFilesError('CONFLICT', '搜图索引分片必须是无硬链接的普通文件');
    }
    return stats;
  }

  /** 只处理已打开项目本代次内的固定编号，写入使用同目录原子替换。 */
  async imagePart(epoch: unknown, part: unknown, content?: Buffer): Promise<Buffer> {
    this.assertUsable();
    if (!this.imageEpoch || epoch !== this.imageEpoch) {
      throw new ProjectFilesError('CONFLICT', '搜图索引已更新，请重试');
    }
    if (typeof part !== 'string' || !/^[0-9a-f]{2}$/.test(part)) {
      throw new ProjectFilesError('INVALID_INPUT', '无效的搜图索引分片编号');
    }
    const name = `v${IMAGE_INDEX_VERSION}-${part}.bin`;
    const target = this.absolutePath(`${IMAGE_PATH}/${name}`);
    const stats = await this.imagePartStats(name);
    if (content === undefined) {
      if (!stats || stats.size > IMAGE_PART_LIMIT) return Buffer.alloc(0);
      return fs.readFile(target);
    }
    // 分片末尾保存统一的 SHA-256 摘要，拒绝不完整的传输。
    const digestSize = 32;
    if (!Buffer.isBuffer(content) || content.length <= digestSize || content.length > IMAGE_PART_LIMIT ||
        !createHash('sha256').update(content.subarray(0, -digestSize)).digest().equals(content.subarray(-digestSize))) {
      throw new ProjectFilesError('INVALID_INPUT', '搜图索引分片校验失败');
    }
    await this.ensureDirectoryChain(IMAGE_PATH);
    await atomicWrite(target, content);
    return Buffer.alloc(0);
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

  /** 本机同一项目只允许一个后端持有端点，独立启动的服务也参与互斥。 */
  private async acquireLock(): Promise<void> {
    const key = sha256Hex(normalizeComparablePath(this.rootPath));
    const lock = createServer((socket) => socket.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        lock.once('error', reject);
        const ready = () => {
          lock.off('error', reject);
          resolve();
        };
        if (process.platform === 'win32') {
          lock.listen('\\\\.\\pipe\\tag-haven-' + key, ready);
        } else if (process.platform === 'linux') {
          lock.listen('\0tag-haven-' + key, ready);
        } else {
          // 无抽象套接字的平台使用回环端口，端口冲突时保守拒绝打开。
          const port = 49152 + (Number.parseInt(key.slice(0, 4), 16) % 16384);
          lock.listen({ host: '127.0.0.1', port, exclusive: true }, ready);
        }
      });
      this.lock = lock.unref();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        throw new ProjectFilesError('LOCKED', '该项目已被其他进程占用');
      }
      throw new ProjectFilesError('CONFLICT', '无法获取项目写锁', { cause: error });
    }
  }

  /** 关闭端点后再允许同一进程重新打开项目。 */
  private async releaseLockAndUnregister(): Promise<void> {
    const lock = this.lock;
    if (lock) await new Promise<void>((resolve) => lock.close(() => resolve()));
    ProjectFiles.openRoots.delete(normalizeComparablePath(this.rootPath));
  }

  /** 恢复未完成提交并加载磁盘状态。 */
  private async recoverAndLoad(): Promise<void> {
    // 部分压缩工具省略空目录。持锁并核验清单后才补齐空的恢复目录。
    for (const directory of [RECOVERY_RELATIVE_DIRECTORY, PROJECT_FILES_DIRECTORY, PROJECT_DATA_DIRECTORY]) {
      const target = path.join(this.rootPath, directory);
      if (!(await lstatOrNull(target))) {
        deserializeProjectManifest(await fs.readFile(path.join(this.rootPath, MANIFEST_RELATIVE_PATH), 'utf8'));
        await fs.mkdir(target);
      }
    }
    const appliedRecordPaths: string[] = [];
    await this.replayRecoveryRecords(appliedRecordPaths);
    const dataFiles = await this.cleanupTempFiles();
    await this.loadDiskState(dataFiles);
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

  /**
   * 扫描当前数据目录，返回受管文件相对路径到文件标识的映射。
   * 仅用于恢复重放时核对磁盘操作确实关联到受管文件，并防止覆盖其他文件的路径。
   */
  private async collectCurrentManagedPaths(): Promise<Map<string, string>> {
    const managed = new Map<string, string>();
    try {
      const dataTree = await walkRegularTree(path.join(this.rootPath, PROJECT_DATA_DIRECTORY), {
        label: '数据目录',
        prefix: PROJECT_DATA_DIRECTORY,
      });
      for (const relativePath of dataTree.files) {
        if (!isAllowedTargetPath(DATA_PREFIX + relativePath)) {
          continue;
        }
        const fileInfo = await this.readFileSafe(`${DATA_PREFIX}${relativePath}`, true);
        if (fileInfo === null) {
          continue;
        }
        const file = deserializeFileMetadata(fileInfo.text);
        if (!matchesDocPath(DATA_PREFIX + relativePath, file.fileId, file.relativePath)) {
          throw new ProjectFilesError('RECOVERY_CONFLICT', '文档路径与原件或标识不一致');
        }
        managed.set(file.relativePath, file.fileId);
      }
    } catch (error) {
      throw new ProjectFilesError(
        'RECOVERY_CONFLICT',
        '恢复记录重放前无法核对当前项目文档，保留现场等待人工处理',
        { cause: error },
      );
    }
    return managed;
  }

  /** 写入时取受管文件路径映射：已加载时直接用内存快照，重放前才扫描数据目录。 */
  private async currentManagedPathsForWrite(): Promise<Map<string, string>> {
    if (this.manifest !== null) {
      const managed = new Map<string, string>();
      for (const record of this.docs.values()) {
        managed.set(record.file.relativePath, record.file.fileId);
      }
      return managed;
    }
    return this.collectCurrentManagedPaths();
  }

  /** 恢复重放中逐段核对根相对路径；路径含链接或未知内容时按恢复冲突保留现场。 */
  private async inspectRecoveryChain(
    record: RecoveryRecord,
    relativePath: string,
  ): Promise<'missing' | 'exists'> {
    try {
      return await this.inspectChain(relativePath);
    } catch (error) {
      if (error instanceof ProjectFilesError) {
        throw new ProjectFilesError(
          'RECOVERY_CONFLICT',
          `恢复记录 ${record.operationId} 与当前磁盘状态冲突，保留现场等待人工处理：${error.message}`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  /** 恢复重放时核对原件是普通非链接文件，且大小与修改时间与记录指纹一致。 */
  private async verifyRecoveryOriginal(
    record: RecoveryRecord,
    rootRelativePath: string,
    sizeBytes: string,
    modifiedAt: string,
  ): Promise<void> {
    let stats: import('node:fs').Stats;
    try {
      stats = await fs.lstat(this.absolutePath(rootRelativePath));
    } catch (error) {
      throw new ProjectFilesError(
        'RECOVERY_CONFLICT',
        `恢复记录 ${record.operationId} 无法核对原件状态，保留现场等待人工处理：${rootRelativePath}`,
        { cause: error },
      );
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new ProjectFilesError(
        'RECOVERY_CONFLICT',
        `恢复记录 ${record.operationId} 遇到非普通文件或链接，保留现场等待人工处理：${rootRelativePath}`,
      );
    }
    if (String(stats.size) !== sizeBytes || stats.mtime.toISOString() !== modifiedAt) {
      throw new ProjectFilesError(
        'RECOVERY_CONFLICT',
        `恢复记录 ${record.operationId} 与当前原件指纹不一致，保留现场等待人工处理：${rootRelativePath}`,
      );
    }
  }

  /**
   * 执行或重放一条磁盘操作：原件改名、原件删除或缩略图清理。
   * 已是预期结果时跳过；路径出现链接、非普通文件、未关联受管文件或指纹不符时保留现场并报冲突。
   */
  private async applyDiskOperation(
    record: RecoveryRecord,
    operation: RecoveryDiskOperation,
    managedPaths: ReadonlyMap<string, string>,
    dryRun = false,
  ): Promise<void> {
    const conflict = (detail: string): never => {
      throw new ProjectFilesError(
        'RECOVERY_CONFLICT',
        `恢复记录 ${record.operationId} 与当前原件状态冲突，保留现场等待人工处理：${detail}`,
      );
    };
    if (operation.kind === 'move-original' || operation.kind === 'upload-original') {
      const source = operation.kind === 'move-original' ? originalRelativePathOf(operation.from) : null;
      const owner = managedPaths.get(originalRelativePathOf(operation.to));
      const oldOwner = source === null ? undefined : managedPaths.get(source);
      if (owner && owner !== operation.fileId) conflict(operation.to);
      if (source !== null && (oldOwner ? oldOwner !== operation.fileId : owner !== operation.fileId)) {
        conflict(operation.from);
      }
      const before = await this.inspectRecoveryChain(record, operation.from);
      const after = await this.inspectRecoveryChain(record, operation.to);
      const from = this.absolutePath(operation.from);
      const to = this.absolutePath(operation.to);
      if (after === 'exists') {
        await this.verifyRecoveryOriginal(record, operation.to, operation.sizeBytes, operation.modifiedAt);
        if (before === 'missing') return;
        // 创建硬链接后中断，只有两个名称确实指向同一原件才继续清理。
        const left = await fs.lstat(from, { bigint: true });
        const right = await fs.lstat(to, { bigint: true });
        if (left.dev !== right.dev || left.ino !== right.ino || !left.ino) conflict(operation.to);
      } else if (before === 'missing' || owner) {
        conflict(operation.to);
      }
      await this.verifyRecoveryOriginal(record, operation.from, operation.sizeBytes, operation.modifiedAt);
      if (dryRun) return;
      // 独占创建，避免检查后出现的同名文件被覆盖。
      if (after === 'missing') await fs.link(from, to);
      await syncDirectoryBestEffort(path.dirname(to));
      await fs.unlink(from);
      await syncDirectoryBestEffort(path.dirname(from));
      return;
    }
    if ('from' in operation) {
      const fromRelativePath = originalRelativePathOf(operation.from);
      const toRelativePath = originalRelativePathOf(operation.to);
      const fromOwner = managedPaths.get(fromRelativePath);
      const toOwner = managedPaths.get(toRelativePath);
      if (toOwner !== undefined && toOwner !== operation.fileId) {
        conflict(operation.to);
      }
      const docStillOld = fromOwner === operation.fileId;
      const docAlreadyNew = toOwner === operation.fileId;
      if (!docStillOld && !docAlreadyNew) {
        conflict(operation.from);
      }
      const fromState = await this.inspectRecoveryChain(record, operation.from);
      const toState = await this.inspectRecoveryChain(record, operation.to);
      const fromAbs = this.absolutePath(operation.from);
      const toAbs = this.absolutePath(operation.to);
      const sameComparable =
        normalizeComparablePath(fromAbs) === normalizeComparablePath(toAbs);
      const renameOriginal = async (): Promise<void> => {
        try {
          await fs.rename(fromAbs, toAbs);
        } catch (error) {
          throw new ProjectFilesError(
            'RECOVERY_CONFLICT',
            `恢复记录 ${record.operationId} 无法完成原件改名，保留现场等待人工处理：${operation.to}`,
            { cause: error },
          );
        }
        await syncDirectoryBestEffort(path.dirname(toAbs));
      };
      if (docStillOld) {
        if (fromState === 'missing') {
          if (toState !== 'exists') {
            conflict(operation.from);
          }
          await this.verifyRecoveryOriginal(record, operation.to, operation.sizeBytes, operation.modifiedAt);
          return;
        }
        await this.verifyRecoveryOriginal(record, operation.from, operation.sizeBytes, operation.modifiedAt);
        if (toState === 'exists') {
          if (!sameComparable) {
            conflict(operation.to);
          }
          if (dryRun) {
            return;
          }
          await renameOriginal();
          return;
        }
        if (dryRun) {
          return;
        }
        await renameOriginal();
        return;
      }
      if (sameComparable) {
        if (toState !== 'exists') {
          conflict(operation.to);
        }
        await this.verifyRecoveryOriginal(record, operation.to, operation.sizeBytes, operation.modifiedAt);
        if (dryRun) {
          return;
        }
        await renameOriginal();
        return;
      }
      if (fromState === 'exists' || toState !== 'exists') {
        conflict(operation.from);
      }
      await this.verifyRecoveryOriginal(record, operation.to, operation.sizeBytes, operation.modifiedAt);
      return;
    }
    if (operation.kind === 'delete-original') {
      const relativePath = originalRelativePathOf(operation.path);
      const state = await this.inspectRecoveryChain(record, operation.path);
      if (state === 'missing') {
        return;
      }
      if (managedPaths.get(relativePath) !== operation.fileId) {
        conflict(operation.path);
      }
      await this.verifyRecoveryOriginal(record, operation.path, operation.sizeBytes, operation.modifiedAt);
      if (dryRun) {
        return;
      }
      try {
        await fs.unlink(this.absolutePath(operation.path));
      } catch (error) {
        throw new ProjectFilesError(
          'RECOVERY_CONFLICT',
          `恢复记录 ${record.operationId} 无法删除原件，保留现场等待人工处理：${operation.path}`,
          { cause: error },
        );
      }
      return;
    }
    const thumbnailState = await this.inspectRecoveryChain(record, operation.path);
    if (thumbnailState === 'missing') {
      return;
    }
    let stats: import('node:fs').Stats;
    try {
      stats = await fs.lstat(this.absolutePath(operation.path));
    } catch (error) {
      throw new ProjectFilesError(
        'RECOVERY_CONFLICT',
        `恢复记录 ${record.operationId} 无法核对缩略图缓存，保留现场等待人工处理：${operation.path}`,
        { cause: error },
      );
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      conflict(operation.path);
    }
    if (dryRun) {
      return;
    }
    try {
      await fs.unlink(this.absolutePath(operation.path));
    } catch (error) {
      throw new ProjectFilesError(
        'RECOVERY_CONFLICT',
        `恢复记录 ${record.operationId} 无法清理缩略图缓存，保留现场等待人工处理：${operation.path}`,
        { cause: error },
      );
    }
  }

  /**
   * 重放一条恢复记录：先磁盘操作再 JSON 目标；已是新版/已删除的跳过，
   * 仍是旧版的继续，内容未知的保留证据并拒绝。
   */
  private async applyRecoveryRecord(record: RecoveryRecord): Promise<void> {
    const diskOperations = record.diskOperations ?? [];
    // 任何磁盘操作或 JSON 写入前先核对全部目标的当前摘要：只允许仍是记录中的旧版或已是新版，
    // 出现离线编辑等未知内容时立即保留现场并拒绝，避免先改动原件或部分文档。
    for (const target of record.targets) {
      const current = await this.readFileSafe(target.relativePath, true);
      const currentSha = current === null ? null : current.digest;
      if (currentSha !== target.newSha256 && currentSha !== target.oldSha256) {
        throw new ProjectFilesError(
          'RECOVERY_CONFLICT',
          `恢复记录 ${record.operationId} 与当前内容冲突，保留现场等待人工处理：${target.relativePath}`,
        );
      }
    }
    const managedPaths =
      diskOperations.length > 0
        ? await this.collectCurrentManagedPaths()
        : new Map<string, string>();
    // 磁盘操作先整体演练一遍：任一操作出现链接、占用、指纹不符或未关联受管文件时，
    // 在改动任何原件或缩略图之前拒绝并保留现场。
    for (const operation of diskOperations) {
      await this.applyDiskOperation(record, operation, managedPaths, true);
    }
    for (const operation of diskOperations) {
      await this.applyDiskOperation(record, operation, managedPaths);
    }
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
  private async cleanupTempFiles(): Promise<string[]> {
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
    const dataFiles: string[] = [];
    for (const relativePath of dataTree.files) {
      if (isTempFileName(path.posix.basename(relativePath))) {
        tempFiles.push(`${DATA_PREFIX}${relativePath}`);
      } else {
        dataFiles.push(relativePath);
      }
    }
    for (const relativePath of tempFiles) {
      await this.deleteFileSafe(relativePath);
    }
    // 复用已校验的目录遍历结果，避免再扫描一遍全部元数据。
    return dataFiles;
  }

  /** 从磁盘加载清单、逐文件文档与原件扫描结果，校验全部引用关系。 */
  private async loadDiskState(dataFiles: string[]): Promise<void> {
    const manifestInfo = await this.readManifestRaw();
    const docs = new Map<string, DocRecord>();
    const files: FileMetadata[] = [];
    const records = readBatches(dataFiles, async (relativePath) => {
      const docRelativePath = DATA_PREFIX + relativePath;
      if (!isAllowedTargetPath(docRelativePath)) {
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
      if (!matchesDocPath(docRelativePath, file.fileId, file.relativePath)) {
        throw new ProjectFilesError('CONFLICT', `文档路径与原件或标识不一致：${docRelativePath}`);
      }
      return { file, docRelativePath, digest: fileInfo.digest };
    });
    for await (const record of records) {
      const { file, docRelativePath } = record;
      if (docs.has(file.fileId)) {
        throw new ProjectFilesError('CONFLICT', `文件标识重复：${docRelativePath}`);
      }
      docs.set(file.fileId, record);
      files.push(file);
    }

    const issues = validateFileSet(manifestInfo.manifest, files);
    if (issues.length > 0) {
      const first = issues[0];
      const detail = first === undefined ? '' : `：${first.path}：${first.message}`;
      throw new ProjectFilesError('INVALID_METADATA', `元数据引用不一致${detail}`);
    }

    const tree = await this.scanOriginalTree();
    this.manifest = manifestInfo.manifest;
    this.manifestDigest = manifestInfo.digest;
    this.docs = docs;
    this.missingIds = new Set(computeMissingIds(docs, tree.files));
    this.setDirectories(tree.directories);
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

  /**
   * 扫描原件目录，返回全部原件的相对路径集合与全部目录（含空目录、已排序）；
   * 遇到链接或特殊条目抛出冲突。
   */
  private async scanOriginalTree(task?: MaintenanceTask): Promise<{ files: Set<string>; directories: string[] }> {
    const observations = new Map<string, FileObservation>();
    const tree = await walkRegularTree(path.join(this.rootPath, PROJECT_FILES_DIRECTORY), {
      label: '原件目录',
      prefix: PROJECT_FILES_DIRECTORY,
    }, task, observations);
    this.observations = observations;
    return { files: new Set(tree.files), directories: [...tree.directories].sort() };
  }

  /** 重新扫描原件目录并更新缺失原件标识与真实目录列表。 */
  private async refreshOriginalState(task?: MaintenanceTask): Promise<void> {
    const tree = await this.scanOriginalTree(task);
    this.missingIds = new Set(computeMissingIds(this.docs, tree.files));
    this.setDirectories(tree.directories);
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

  /** 同名镜像目录需要容纳子文档，优先为目录保留位置。 */
  private documentPath(file: FileMetadata): string {
    const target = dataDocRelativePathFor(file.fileId, file.relativePath);
    return this.directoryKeys.has(normalizeComparablePath(target.slice(DATA_PREFIX.length)))
      ? uuidDocPath(file.fileId, file.relativePath, DIRECTORY_CONFLICT_PREFIX)
      : target;
  }

  /** 可终止的纳管只新增独立文档。先校验整组身份，再逐个原子发布，避免每项重建快照。 */
  private async commitAdoptions(files: FileMetadata[], task: MaintenanceTask): Promise<void> {
    const manifest = this.requireManifest();
    await this.assertManifestUnchanged();
    const existing = [...this.docs.values()].map((record) => record.file);
    const issue = validateFileSet(manifest, [...existing, ...files])[0];
    if (issue) throw new ProjectFilesError('INVALID_INPUT', issue.message);

    const progress = task.progress;
    Object.assign(progress, { phase: 'writing', done: 0, total: files.length });
    const publish = async (file: FileMetadata) => {
      const relativePath = this.documentPath(file);
      const content = serializeFileMetadata(file);
      const digest = sha256Hex(content);
      const target = { relativePath, content, oldSha256: null, newSha256: digest };
      this.validateTargets([target]);
      await this.preflightTargets([target]);
      if (progress.stopping) return;
      await this.applyDirectTarget(target);
      this.docs.set(file.fileId, { file, docRelativePath: relativePath, digest });
      progress.done++;
    };
    try {
      for (let i = 0; i < files.length && !progress.stopping; i += ADOPTION_CONCURRENCY) {
        // 失败也要等本组所有写入结束，之后才能同步索引、释放项目队列。
        const group = files.slice(i, i + ADOPTION_CONCURRENCY);
        const results = await Promise.allSettled(group.map(publish));
        for (const result of results) {
          if (result.status === 'rejected') throw result.reason;
        }
      }
    } finally {
      task.indexing();
      if (progress.done > 0) await this.refreshOriginalState();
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

  /** 提交前核对清单文件未被外部修改；并发编辑要求重新加载，不以后写覆盖。 */
  private async assertManifestUnchanged(): Promise<void> {
    const manifestOnDisk = await this.readFileSafe(MANIFEST_RELATIVE_PATH, false);
    if (manifestOnDisk === null || manifestOnDisk.digest !== this.manifestDigest) {
      throw new ProjectFilesError(
        'CONFLICT',
        `清单内容与打开时不一致或被外部修改，拒绝覆盖：${MANIFEST_RELATIVE_PATH}`,
      );
    }
  }

  /** 提交的内部实现；调用方负责串行与可用性检查。 */
  private async commitInternal(
    request: ProjectCommitRequest,
    operations: readonly RecoveryDiskOperation[] = [],
  ): Promise<ProjectSnapshot> {
    const manifest = this.requireManifest();
    await this.assertManifestUnchanged();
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
    const updates: DocRecord[] = [];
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
        const existing = this.docs.get(file.fileId);
        if (existing && serializeFileMetadata(existing.file) === serializeFileMetadata(file)) continue;
        const plan = planDocument(file, this.documentPath(file), existing);
        updates.push(plan.record);
        targets.push(...plan.targets);
      }
    }
    if (targets.length === 0) {
      return this.buildSnapshot();
    }

    this.validateTargets(targets);
    await this.preflightTargets(targets);
    await this.publishTargets(targets, operations);

    // 清单、标签与备注不改变原件位置。新增或重绑定仍重新对账。
    const pathsChanged = providedFiles?.some(
      (file) => this.docs.get(file.fileId)?.file.relativePath !== file.relativePath,
    );
    if (manifestChanged) {
      this.manifest = nextManifest;
      this.manifestDigest = sha256Hex(nextManifestContent);
    }
    for (const record of updates) this.docs.set(record.file.fileId, record);
    if (pathsChanged) await this.refreshOriginalState();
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
      if (target.content === null && current !== null) target.oldContent = current.text;
      if (currentSha !== target.oldSha256) {
        throw new ProjectFilesError(
          'CONFLICT',
          `目标内容与打开时不一致或存在未知内容，拒绝覆盖：${target.relativePath}`,
        );
      }
    }
  }

  /**
   * 发布提交目标：没有磁盘操作的单目标直接原子替换/删除；
   * 多目标或含原件/缩略图磁盘操作时先持久化恢复记录，再按「磁盘操作 → JSON 目标」发布，
   * 全部完成后删除恢复记录。中途失败时保留记录并让实例不可继续使用。
   */
  private async publishTargets(
    targets: readonly RecoveryTarget[],
    diskOperations: readonly RecoveryDiskOperation[] = [],
  ): Promise<void> {
    if (diskOperations.length === 0 && targets.length === 1) {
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
      ...(diskOperations.length > 0 ? { diskOperations: [...diskOperations] } : {}),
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
      if (diskOperations.length > 0) {
        const managedPaths = await this.currentManagedPathsForWrite();
        for (const operation of diskOperations) {
          await this.applyDiskOperation(record, operation, managedPaths, true);
        }
        for (const operation of diskOperations) {
          await this.applyDiskOperation(record, operation, managedPaths);
        }
      }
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
      directories: [...this.directories],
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
