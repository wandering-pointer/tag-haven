/**
 * 单项目业务编排：串联目录读写、标签领域纯函数、关系投影与检索执行。
 *
 * 写入顺序固定为「先提交 JSON 事实，再替换关系投影」：ProjectFiles 提交成功即视为业务保存完成，
 * 随后调用 ProjectIndex.replace 同步关系库；索引同步失败不回滚 JSON，而是让状态带上
 * indexReady=false，并暂停后续修改与查询，直到显式调用 rebuildIndex 重建。
 * 所有操作在本实例的队列中串行执行，避免「读取快照—计算—提交」之间的并发覆盖。
 */
import type { MaintenanceTask } from '../lib/maintenance-task.js';
import fs from 'node:fs/promises';
import { openProjectDatabase } from '../repositories/project-database.js';

import type { PrismaClient } from '@prisma/client';

import {
  MetadataValidationError,
  normalizeDisplayName,
  normalizeName,
  type FileMetadata,
  type FileObservation,
  type FileSource,
  type ProjectManifest,
  type Tag,
  type TagColor,
  type TagGroup,
} from '../lib/metadata.js';
import {
  ProjectFiles,
  ProjectFilesError,
  type ProjectCommitRequest,
  type ProjectSnapshot,
} from '../repositories/project-files.js';
import {
  ProjectIndex,
  ProjectIndexError,
  type ProjectIndexSearchSnapshot,
} from '../repositories/project-index.js';
import {
  searchFiles,
  type SearchAnchor,
  type SearchCache,
  type SearchResultItem,
  type SearchSortBy,
  type SearchSortOrder,
} from './search.js';
import {
  previewImageFile,
  previewTextFile,
  resolveProjectOriginal,
  type ImagePreview,
  type TextPreview,
} from './preview.js';
import { openWithSystemDefault } from '../lib/system-open.js';
import { canOpenDocument } from '@tag-haven/shared';
import {
  TagOperationError,
  assignGroupToFile,
  assignTagNamesToFile,
  assignTagsToFile,
  createGroup,
  createTag,
  deleteGroup,
  deleteTag,
  removeTagsFromFile,
  renameGroup,
  renameTag,
  reorderFileTags,
  reorderGroups,
  setFileNote,
  setFileTags,
  setGroupTags,
  type FileMutationResult,
} from './tags.js';

/** 请求体字段校验用的固定文案。 */
const MESSAGE_REQUEST_OBJECT = '请求体必须为对象';
const MESSAGE_INDEX_UNAVAILABLE_WRITE = '索引不可用，请先重建索引后再修改项目';
const MESSAGE_INDEX_UNAVAILABLE_QUERY = '索引不可用，请先重建索引后再查询';
const MESSAGE_REVISION_CONFLICT = '项目清单已被修改，请重新加载后再试';
const MESSAGE_PROJECT_NOT_INITIALIZED = '项目尚未初始化，请先初始化项目';
const MESSAGE_ALREADY_INITIALIZED = '项目已初始化，不能重复初始化';

/** 业务编排错误类别。 */
export type ProjectErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'REVISION_CONFLICT'
  | 'PROJECT_NOT_INITIALIZED'
  | 'ALREADY_INITIALIZED'
  | 'INDEX_UNAVAILABLE'
  | 'SERVICE_UNAVAILABLE';

/** 业务编排中的可预期错误；中文消息与状态码由应用错误处理原样返回给 4xx。 */
export class ProjectError extends Error {
  /** 错误类别。 */
  readonly code: ProjectErrorCode;

  /** 建议的 HTTP 状态码。 */
  readonly statusCode: number;

  constructor(code: ProjectErrorCode, message: string, statusCode: number, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProjectError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/** 编排层使用的日志接口；只记录内部异常，不记录密钥与绝对路径。 */
export interface ProjectServiceLogger {
  /** 记录一次内部失败；上下文可带 err 字段。 */
  error(context: Record<string, unknown>, message: string): void;
}

/** 编排服务的依赖。 */
export interface ProjectServiceOptions {
  /** 仅隔离测试注入独立客户端；正常运行由项目持有连接。 */
  prisma?: PrismaClient;
  /** 服务端显式配置的项目根目录。 */
  root: string;
  /** 当前时间来源，缺省取系统时间；测试可注入。 */
  now?: () => Date;
  /** 内部失败日志；缺省不记录。 */
  logger?: ProjectServiceLogger;
  /** 用系统默认程序打开已核验的绝对路径；仅隔离测试注入，正常运行交给系统打开。 */
  openFile?: (absolutePath: string) => Promise<void>;
}

/** 逐文件视图直接展示文件自身的名称，不在预设库中查找。 */
export interface PublicFileMetadata {
  formatVersion: number;
  projectId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  fileId: string;
  relativePath: string;
  tags: string[];
  /** 文件备注；未设置时不出现该字段。 */
  note?: string;
  observation?: FileObservation;
  source?: FileSource;
  /** 原件当前是否在线；缺失原件但元数据完好的文件为 false。 */
  present: boolean;
}

/** 项目空间条目：由文件相对路径的父目录推导，根目录的 name 为项目名。 */
export interface ProjectSpaceEntry {
  /** 相对目录路径；根目录为空串。 */
  path: string;
  /** 父目录路径；根目录为 null。 */
  parentPath: string | null;
  /** 显示名：目录最后一段，根目录为项目显示名。 */
  name: string;
}

/** 未初始化项目的状态。 */
export interface ProjectStateUninitialized {
  status: 'uninitialized';
}

/** 已初始化项目的状态：清单、文件、缺失原件与索引可用性。 */
export interface ProjectStateReady {
  status: 'ready';
  /** 关系投影是否与当前 JSON 事实同代；false 时需要先重建索引。 */
  indexReady: boolean;
  /** 当前索引代次；没有投影时为 null。 */
  indexGeneration: number | null;
  /** 最新项目清单，包含全部预设标签与快捷组。 */
  manifest: ProjectManifest;
  /** 文件元数据及其原件状态。 */
  files: PublicFileMetadata[];
  /** 缺少原件的文档标识，与 `files[].present` 一致。 */
  missingIds: string[];
  /** 由文件父目录推导的空间列表，根目录在最前。 */
  spaces: ProjectSpaceEntry[];
}

/** 项目状态响应。 */
export type ProjectState = ProjectStateUninitialized | ProjectStateReady;

/** 标签与快捷组写入后的响应。 */
export interface LexiconMutationResponse {
  manifest: ProjectManifest;
  changed: boolean;
  tag?: Tag;
  group?: TagGroup;
  indexReady: boolean;
  indexGeneration: number | null;
}

/** 单个文件赋标后的响应。 */
export interface FileTagMutationResponse {
  manifest: ProjectManifest;
  /** 赋标只写文件，预设库不会随之改变。 */
  manifestChanged: false;
  file: PublicFileMetadata;
  /** 文件元数据是否发生变化（修订号是否推进）。 */
  changed: boolean;
  indexReady: boolean;
  indexGeneration: number | null;
}

/** 永久删除在线原件后的响应：被删除文件不再出现在项目状态中。 */
export interface FileDeleteResponse {
  manifest: ProjectManifest;
  /** 删除只写文件，预设库不会随之改变。 */
  manifestChanged: false;
  /** 被删除文件的标识。 */
  fileId: string;
  /** 固定为 true，表示原件、逐文件元数据与缩略图缓存已永久删除。 */
  deleted: true;
  indexReady: boolean;
  indexGeneration: number | null;
}

/** 批量赋标的单个文件结果。 */
export interface BatchFileResult {
  fileId: string;
  status: 'completed' | 'conflict' | 'unprocessed';
  changed?: boolean;
  code?: string;
  message?: string;
  file?: PublicFileMetadata;
}

/** 批量赋标的响应。 */
export interface BatchAssignmentResponse {
  manifest: ProjectManifest;
  manifestChanged: false;
  results: BatchFileResult[];
  indexReady: boolean;
  indexGeneration: number | null;
}

/** 查询响应中的单个文件：在检索结果上补充展示所需字段与标签显示名。 */
export interface ProjectQueryItem {
  fileId: string;
  relativePath: string;
  fileName: string;
  directory: string;
  updatedAt: string;
  revision: number | null;
  sizeBytes: string | null;
  modifiedAt: string | null;
  present: boolean;
  previewable: boolean;
  tags: string[];
}

/** 查询响应。 */
export interface ProjectQueryResponse {
  projectId: string;
  indexGeneration: number;
  queryFingerprint: string;
  items: ProjectQueryItem[];
  total: number;
  limit: number;
  nextAnchor: SearchAnchor | null;
}

/** 原件纳管响应。 */
export interface AdoptFileResponse {
  state: ProjectStateReady;
  file: PublicFileMetadata;
}

/** 整批纳管响应：只返回完整最新项目状态。 */
export interface AdoptBatchResponse {
  state: ProjectStateReady;
}

/** 候选差异响应。 */
export interface ProjectCandidatesResponse {
  newPaths: string[];
  missingIds: string[];
  indexReady: boolean;
  indexGeneration: number | null;
}

/** 索引状态摘要。 */
interface IndexStatus {
  indexReady: boolean;
  indexGeneration: number | null;
}

/** 索引核对结果：除状态外附带同一次读取得到的检索快照；索引不可用时为 null。 */
interface IndexCheck extends IndexStatus {
  searchSnapshot: ProjectIndexSearchSnapshot | null;
}

/** 判断是否为非数组的普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 构造输入错误。 */
function invalidInput(message: string): ProjectError {
  return new ProjectError('INVALID_INPUT', message, 400);
}

/** 校验请求体为对象。 */
function expectObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw invalidInput(label);
  }
  return value;
}

/** 拒绝对象中的未知字段，避免静默忽略拼写错误。 */
function assertAllowedKeys(obj: Record<string, unknown>, allowedKeys: readonly string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.includes(key)) {
      throw invalidInput(`请求包含未知字段：${key}`);
    }
  }
}

/** 校验请求体顶层字段。 */
function expectBody(rawBody: unknown): Record<string, unknown> {
  return expectObject(rawBody, MESSAGE_REQUEST_OBJECT);
}

/**
 * 解析预览接口的字节上限：可缺省，数字原样交给预览服务校验，纯十进制正整数字符串转换为数字；
 * 其他写法（空串、负数、小数、空白、非数字）直接拒绝，具体范围由预览服务判定。
 */
function readPreviewMaxBytes(raw: unknown): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw === 'number') {
    return raw;
  }
  if (typeof raw === 'string' && /^[1-9][0-9]*$/.test(raw)) {
    return Number(raw);
  }
  throw invalidInput('预览字节上限必须为正整数');
}

/** 校验单文件写操作请求中的预期文件修订号，必须为正整数。 */
function readExpectedFileRevision(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw invalidInput('文件修订号必须为正整数');
  }
  return raw;
}

/** 取路径参数中的字符串标识并规范为小写比较形式。 */
function readPathIdentifier(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalidInput(`${label}必须为非空字符串`);
  }
  return raw.trim().toLowerCase();
}

/** 从相对路径取父目录；根层文件返回空串。 */
function parentDirectoryOf(relativePath: string): string {
  const separatorIndex = relativePath.lastIndexOf('/');
  return separatorIndex === -1 ? '' : relativePath.slice(0, separatorIndex);
}

/** 从相对路径取文件名。 */
function fileNameOf(relativePath: string): string {
  return relativePath.slice(relativePath.lastIndexOf('/') + 1);
}

/**
 * 由文件集合与原件目录下的真实目录推导空间列表；根目录的显示名取项目名。
 * 真实目录包含空目录与外部已有目录，目录被外部删除后不会继续显示。
 */
function deriveSpaces(
  manifest: ProjectManifest,
  files: readonly FileMetadata[],
  directories: readonly string[],
): ProjectSpaceEntry[] {
  const directoryPaths = new Set<string>(['']);
  for (const file of files) {
    let current = parentDirectoryOf(file.relativePath);
    while (current !== '') {
      directoryPaths.add(current);
      current = parentDirectoryOf(current);
    }
  }
  for (const directory of directories) {
    let current = directory;
    while (current !== '') {
      directoryPaths.add(current);
      current = parentDirectoryOf(current);
    }
  }
  const sortedPaths = [...directoryPaths].sort((left, right) => {
    if (left === right) {
      return 0;
    }
    if (left === '') {
      return -1;
    }
    if (right === '') {
      return 1;
    }
    return normalizeName(left) < normalizeName(right) ? -1 : normalizeName(left) > normalizeName(right) ? 1 : 0;
  });
  return sortedPaths.map((directoryPath) => ({
    path: directoryPath,
    parentPath: directoryPath === '' ? null : parentDirectoryOf(directoryPath),
    name: directoryPath === '' ? manifest.name : fileNameOf(directoryPath),
  }));
}

/** 原样保留标签的顺序与写法，附上原件在线状态。 */
function toPublicFile(
  file: FileMetadata,
  missingIds: ReadonlySet<string>,
): PublicFileMetadata {
  const publicFile: PublicFileMetadata = {
    formatVersion: file.formatVersion,
    projectId: file.projectId,
    revision: file.revision,
    createdAt: file.createdAt,
    updatedAt: file.updatedAt,
    fileId: file.fileId,
    relativePath: file.relativePath,
    tags: [...file.tags],
    present: !missingIds.has(file.fileId),
  };
  if (file.observation !== undefined) {
    publicFile.observation = file.observation;
  }
  if (file.source !== undefined) {
    publicFile.source = file.source;
  }
  if (file.note !== undefined) {
    publicFile.note = file.note;
  }
  return publicFile;
}

/** 把目录读写错误转换为带状态码的编排错误；原消息为中文且不含绝对路径。 */
function mapProjectFilesError(error: unknown): Error {
  if (error instanceof ProjectError) {
    return error;
  }
  if (error instanceof MetadataValidationError) {
    return new ProjectError('INVALID_INPUT', error.message, 400, { cause: error });
  }
  if (!(error instanceof ProjectFilesError)) {
    return error instanceof Error ? error : new Error('项目访问失败');
  }
  switch (error.code) {
    case 'INVALID_ROOT':
    case 'INVALID_LAYOUT':
    case 'INVALID_INPUT':
    case 'INVALID_MANIFEST':
    case 'INVALID_METADATA':
    case 'UNKNOWN_CONTENT':
    case 'RECOVERY_INVALID':
    case 'CONFIRMATION_REQUIRED':
      return new ProjectError('INVALID_INPUT', error.message, 400, { cause: error });
    case 'NOT_FOUND':
      return new ProjectError('NOT_FOUND', error.message, 404, { cause: error });
    case 'CONFLICT':
    case 'ALREADY_OPEN':
    case 'MANIFEST_MISSING':
    case 'RECOVERY_CONFLICT':
    case 'RECOVERY_REQUIRED':
    case 'LOCKED':
      return new ProjectError('CONFLICT', error.message, 409, { cause: error });
    case 'CLOSED':
      return new ProjectError('SERVICE_UNAVAILABLE', error.message, 503, { cause: error });
    default:
      return error;
  }
}

/** 把关系投影错误转换为编排错误；数据冲突可提示，结构异常按内部错误处理。 */
function mapProjectIndexError(error: unknown): Error {
  if (error instanceof ProjectIndexError) {
    if (error.code === 'CONFLICT') {
      return new ProjectError('CONFLICT', error.message, 409, { cause: error });
    }
    return new ProjectError('SERVICE_UNAVAILABLE', '项目索引更新失败', 500, { cause: error });
  }
  return error instanceof Error ? error : new Error('项目索引更新失败');
}

/**
 * 单项目业务编排入口：持有目录读写实例与关系投影，所有公开方法都经内部队列串行执行。
 * 编排层不直接访问 Prisma 模型，只通过 ProjectIndex 读写关系库；不返回绝对路径。
 */
export class ProjectService {
  private readonly root: string;
  private readonly now: () => Date;
  private readonly logger: ProjectServiceLogger | undefined;
  private readonly injected?: PrismaClient;
  /** 用系统默认程序打开原件；测试可注入替身避免真的弹出外部程序。 */
  private readonly openPathWithSystem: (absolutePath: string) => Promise<void>;
  private owned?: PrismaClient;
  private index!: ProjectIndex;
  /** 仅供查询使用，页面响应不暴露缓存的元数据引用。 */
  private queryView?: {
    epoch: number;
    snapshot: ProjectSnapshot;
    missing: Set<string>;
    fileById: Map<string, ProjectSnapshot['files'][number]>;
    cache: SearchCache;
  };
  private files: ProjectFiles | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: ProjectServiceOptions) {
    this.root = options.root;
    this.now = options.now ?? ((): Date => new Date());
    this.logger = options.logger;
    this.injected = options.prisma;
    this.openPathWithSystem = options.openFile ?? openWithSystemDefault;
  }

  /** 先持锁再建库，副本缺库时直接使用本目录 JSON 恢复投影。 */
  private async attach(files: ProjectFiles, initializing = false): Promise<void> {
    try {
      const database = this.injected
        ? { prisma: this.injected, created: false }
        : await openProjectDatabase(this.root);
      if (!this.injected) this.owned = database.prisma;
      this.index = new ProjectIndex(database.prisma);
      const snapshot = this.snapshotOf(files);
      if (initializing || database.created || (!this.injected &&
          !(await this.index.hasProject(snapshot.manifest.projectId)))) {
        await this.tryReplaceIndex(snapshot);
      }
      this.files = files;
    } catch (error) {
      try {
        await this.owned?.$disconnect();
      } finally {
        this.owned = undefined;
        await files.close();
      }
      if ((error as { statusCode?: number }).statusCode === 409) throw error;
      throw new ProjectError('CONFLICT', '无法打开项目索引，请检查目录权限与数据库完整性', 409);
    }
  }

  /** 在当前队列尾部追加一个任务；任务失败不阻断后续任务。 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 判断项目根是否缺失或为空：这两种情况视为未初始化，其他情况交给目录层校验。 */
  private async isRootMissingOrEmpty(): Promise<boolean> {
    let stats: import('node:fs').Stats;
    try {
      stats = await fs.lstat(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return true;
      }
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      return false;
    }
    const entries = await fs.readdir(this.root);
    return entries.length === 0;
  }

  /** 懒打开项目：未初始化返回 null，已初始化尝试打开并映射错误。 */
  private async ensureOpened(): Promise<ProjectFiles | null> {
    if (this.files !== null) {
      return this.files;
    }
    if (await this.isRootMissingOrEmpty()) {
      return null;
    }
    try {
      await this.attach(await ProjectFiles.open(this.root));
    } catch (error) {
      throw mapProjectFilesError(error);
    }
    return this.files;
  }

  /** 要求项目已初始化，否则返回 409。 */
  private async requireOpened(): Promise<ProjectFiles> {
    const files = await this.ensureOpened();
    if (files === null) {
      throw new ProjectError('PROJECT_NOT_INITIALIZED', MESSAGE_PROJECT_NOT_INITIALIZED, 409);
    }
    return files;
  }

  /** 读快照并把目录层异常转换为编排错误。 */
  private snapshotOf(files: ProjectFiles, fileId?: string): ProjectSnapshot {
    try {
      return fileId === undefined ? files.snapshot : files.snapshotForFile(fileId);
    } catch (error) {
      throw mapProjectFilesError(error);
    }
  }

  /** 调用返回 Promise 的目录操作并映射错误。 */
  private async withFiles<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch (error) {
      throw mapProjectFilesError(error);
    }
  }

  /**
   * 检查关系投影是否与当前 JSON 快照逐字段一致：清单摘要、标签、文件观察与检索字段、
   * 有效赋标、快捷组与组成员顺序都要匹配；任何遗漏或孤立关联都视为索引不可用。
   * 由 ProjectIndex.inspect 单次读取并比对，避免服务层重复读库或维护第二套比较规则。
   */
  private async inspectIndex(snapshot: ProjectSnapshot, reuse = false): Promise<IndexCheck> {
    let inspection;
    try {
      inspection = await this.index.inspect(snapshot, reuse);
    } catch (error) {
      if (error instanceof ProjectIndexError) {
        // 快照自身不合法属于内部异常，按索引不可用处理并交给重建流程暴露问题。
        this.logger?.error({ err: error }, '项目索引一致性核对失败');
        return { indexReady: false, indexGeneration: null, searchSnapshot: null };
      }
      throw error;
    }
    if (inspection === null) {
      return { indexReady: false, indexGeneration: null, searchSnapshot: null };
    }
    return {
      indexReady: inspection.consistent,
      indexGeneration: inspection.indexGeneration,
      searchSnapshot: inspection.consistent ? inspection.searchSnapshot : null,
    };
  }

  /** 写操作或查询前要求索引可用，不可用时返回带场景文案的 409。 */
  private async requireIndexReady(
    snapshot: ProjectSnapshot,
    purpose: 'write' | 'query',
  ): Promise<IndexCheck> {
    const status = await this.inspectIndex(snapshot, purpose === 'query');
    if (!status.indexReady) {
      const message =
        purpose === 'query' ? MESSAGE_INDEX_UNAVAILABLE_QUERY : MESSAGE_INDEX_UNAVAILABLE_WRITE;
      throw new ProjectError('INDEX_UNAVAILABLE', message, 409);
    }
    return status;
  }

  /** 按当前快照同步关系投影；失败只记日志并返回不可用状态，不回滚已提交 JSON。 */
  private async tryReplaceIndex(snapshot: ProjectSnapshot, incremental = false): Promise<IndexStatus> {
    try {
      const result = await this.index.replace(snapshot, incremental);
      return { indexReady: true, indexGeneration: result.indexGeneration };
    } catch (error) {
      this.logger?.error({ err: error }, '项目索引更新失败');
      let generation: number | null = null;
      try {
        const projection = await this.index.readProject(snapshot.manifest.projectId);
        generation = projection?.project.indexGeneration ?? null;
      } catch {
        generation = null;
      }
      return { indexReady: false, indexGeneration: generation };
    }
  }

  /** 提交 JSON 事实并同步索引；提交失败抛出带状态码的错误，索引失败保留可用性标志。 */
  private async commitAndSync(request: ProjectCommitRequest): Promise<{
    snapshot: ProjectSnapshot;
    indexReady: boolean;
    indexGeneration: number | null;
  }> {
    const files = this.files;
    if (files === null) {
      throw new ProjectError('PROJECT_NOT_INITIALIZED', MESSAGE_PROJECT_NOT_INITIALIZED, 409);
    }
    const result = await this.withFiles(() => files.commit(request));
    const indexStatus = await this.tryReplaceIndex(result.snapshot, true);
    return { snapshot: result.snapshot, ...indexStatus };
  }

  /** 组合已初始化项目的完整状态响应。 */
  private async buildState(files: ProjectFiles, snapshot = this.snapshotOf(files)): Promise<ProjectStateReady> {
    const indexStatus = await this.inspectIndex(snapshot);
    const missing = new Set(snapshot.missingIds);
    return {
      status: 'ready',
      indexReady: indexStatus.indexReady,
      indexGeneration: indexStatus.indexGeneration,
      manifest: snapshot.manifest,
      files: snapshot.files.map((file) => toPublicFile({ ...file, observation: files.observedFile(file) }, missing)),
      missingIds: [...snapshot.missingIds],
      spaces: deriveSpaces(snapshot.manifest, snapshot.files, snapshot.directories ?? []),
    };
  }

  /** 常驻项目仅在图片写入期间打开，复用正常锁、恢复与索引检查。 */
  async openForCapture(projectId: string): Promise<void> {
    const files = await this.withFiles(() => ProjectFiles.open(this.root, projectId));
    await this.attach(files);
    if (files.captureContext().projectId !== projectId) {
      throw new ProjectError('CONFLICT', '项目标识不一致，请重新授权', 409);
    }
  }

  /** 读取已打开项目的目录，不触发项目打开。 */
  captureContext() {
    return this.files?.captureContext() ?? null;
  }

  /** 将已识别的图片和附加信息纳入同一次原件上传。 */
  captureImage(directory: string, name: string, bytes: Buffer,
    metadata: Pick<FileMetadata, 'tags' | 'note'>) {
    async function* content() { yield bytes; }
    return this.writeOriginal((files) =>
      files.uploadFile(directory, name, content(), bytes.length, metadata));
  }

  /** 读取当前状态：未初始化与已初始化分别返回不同状态。 */
  getState(): Promise<ProjectState> {
    return this.enqueue(async () => {
      const alreadyOpen = this.files !== null;
      const files = await this.ensureOpened();
      if (files === null) {
        return { status: 'uninitialized' } satisfies ProjectStateUninitialized;
      }
      // 首次打开已扫描原件。后续状态请求仍刷新目录，并直接消费刷新返回的快照。
      const snapshot = alreadyOpen ? await this.withFiles(() => files.scanDirectories()) : this.snapshotOf(files);
      return this.buildState(files, snapshot);
    });
  }

  /** 显式初始化空项目：创建固定目录与初始清单，并立即建立关系投影。 */
  initialize(rawBody: unknown): Promise<ProjectState> {
    return this.enqueue(async () => {
      if (this.files !== null) {
        throw new ProjectError('ALREADY_INITIALIZED', MESSAGE_ALREADY_INITIALIZED, 409);
      }
      // 已有可打开的项目时按重复初始化拒绝；根非空但布局不合法时由目录层给出具体原因。
      const existing = await this.ensureOpened();
      if (existing !== null) {
        throw new ProjectError('ALREADY_INITIALIZED', MESSAGE_ALREADY_INITIALIZED, 409);
      }
      const body = expectBody(rawBody);
      assertAllowedKeys(body, ['name', 'tags', 'groups', 'projectId']);
      const files = await this.withFiles(() =>
        ProjectFiles.initialize(this.root, {
          name: body.name as string,
          tags: body.tags as Tag[] | undefined,
          groups: body.groups as TagGroup[] | undefined,
          projectId: body.projectId as string | undefined,
        }),
      );
      await this.attach(files, true);
      return this.buildState(files);
    });
  }

  /** 重新扫描原件并更新缺失标记，再同步索引状态；未初始化时返回未初始化状态。 */
  refresh(task?: MaintenanceTask): Promise<ProjectState> {
    return this.enqueue(async () => {
      const files = await this.ensureOpened();
      if (files === null) {
        return { status: 'uninitialized' } satisfies ProjectStateUninitialized;
      }
      const snapshot = await this.withFiles(() => files.refresh(task));
      task?.indexing();
      await this.tryReplaceIndex(snapshot);
      return this.buildState(files);
    });
  }

  /** 列出未纳管的新原件与缺少原件的文件标识；扫描同时刷新缺失标记并同步索引。 */
  getCandidates(task?: MaintenanceTask): Promise<ProjectCandidatesResponse> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const candidates = await this.withFiles(() => files.scanCandidates(task));
      task?.indexing();
      const snapshot = this.snapshotOf(files);
      const indexStatus = await this.tryReplaceIndex(snapshot);
      return {
        newPaths: [...candidates.newPaths],
        missingIds: [...candidates.missingIds],
        indexReady: indexStatus.indexReady,
        indexGeneration: indexStatus.indexGeneration,
      };
    });
  }

  /** 显式确认纳管原件：生成新的逐文件文档并同步索引。 */
  adopt(rawBody: unknown): Promise<AdoptFileResponse> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const body = expectBody(rawBody);
      assertAllowedKeys(body, ['relativePath', 'confirm', 'tags']);
      const snapshot = this.snapshotOf(files);
      await this.requireIndexReady(snapshot, 'write');
      const adopted = await this.withFiles(() =>
        files.adoptFile(body.relativePath as string, {
          confirm: body.confirm === true,
          tags: body.tags as string[] | undefined,
        }),
      );
      const afterAdopt = this.snapshotOf(files);
      await this.tryReplaceIndex(afterAdopt, true);
      const state = await this.buildState(files);
      const missing = new Set(state.missingIds);
      return { state, file: toPublicFile(adopted, missing) };
    });
  }

  /**
   * 显式确认整批纳管原件：请求体只接受 relativePaths 与 confirm，必须显式 confirm: true。
   * 带任务标识时允许按文件终止，返回最终已提交的状态；普通请求沿用整批提交。
   */
  adoptBatch(rawBody: unknown, task?: MaintenanceTask): Promise<AdoptBatchResponse> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const body = expectBody(rawBody);
      assertAllowedKeys(body, ['relativePaths', 'confirm']);
      if (!Array.isArray(body.relativePaths)) {
        throw invalidInput('relativePaths 必须为数组');
      }
      const snapshot = this.snapshotOf(files);
      await this.requireIndexReady(snapshot, 'write');
      try {
        await this.withFiles(() =>
          files.adoptFiles(body.relativePaths as string[], {
            confirm: body.confirm === true,
            now: this.now(),
          }, task),
        );
      } catch (error) {
        // 中途磁盘错误也要同步已经原子落盘的部分。
        if (task?.progress.phase === 'indexing' && task.progress.done > 0) {
          await this.tryReplaceIndex(this.snapshotOf(files), true);
        }
        throw error;
      }
      task?.indexing();
      const afterAdopt = this.snapshotOf(files);
      await this.tryReplaceIndex(afterAdopt, true);
      return { state: await this.buildState(files) };
    });
  }

  /**
   * 在原件目录下创建真实目录（支持嵌套），返回包含全部真实目录的最新状态。
   * 只改变磁盘目录与空间视图，不修改清单与受管文件，因此不需要重建空间索引。
   */
  createSpace(rawBody: unknown): Promise<ProjectStateReady> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const body = expectBody(rawBody);
      assertAllowedKeys(body, ['path']);
      if (typeof body.path !== 'string') {
        throw invalidInput('目录路径必须为字符串');
      }
      await this.withFiles(() => files.createSpace(body.path as string));
      return this.buildState(files);
    });
  }

  /**
   * 外部移动原件后显式重新绑定文件身份：只改该文件的相对路径与观察值，保留标识、标签与来源。
   * 请求体只接受 fileId、relativePath、expectedRevision、confirm；必须显式 confirm: true。
   * 先提交 JSON 元数据，再按最新快照同步关系投影，最后返回完整最新项目状态。
   */
  rebind(rawBody: unknown): Promise<ProjectStateReady> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const body = expectBody(rawBody);
      assertAllowedKeys(body, ['fileId', 'relativePath', 'expectedRevision', 'confirm']);
      const snapshot = this.snapshotOf(files);
      await this.requireIndexReady(snapshot, 'write');
      await this.withFiles(() =>
        files.rebindFile(body.fileId as string, body.relativePath as string, {
          confirm: body.confirm === true,
          expectedRevision: body.expectedRevision as number,
          now: this.now(),
        }),
      );
      const afterRebind = this.snapshotOf(files);
      await this.tryReplaceIndex(afterRebind, true);
      return this.buildState(files);
    });
  }

  /** 按当前 JSON 事实重建关系投影：先重扫原件状态，再整体替换投影。未初始化返回 409。 */
  rebuildIndex(): Promise<ProjectStateReady> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const snapshot = await this.withFiles(() => files.refresh());
      try {
        await this.index.replace(snapshot);
      } catch (error) {
        this.logger?.error({ err: error }, '项目索引重建失败');
        throw mapProjectIndexError(error);
      }
      return this.buildState(files);
    });
  }

  /** 标签写入前的公共准备：取快照、核对请求字段并确认索引可用。 */
  private async prepareLexiconWrite(
    rawBody: unknown,
    allowedKeys: readonly string[],
  ): Promise<{ files: ProjectFiles; snapshot: ProjectSnapshot; body: Record<string, unknown>; indexStatus: IndexStatus }> {
    const files = await this.requireOpened();
    const body = expectBody(rawBody);
    assertAllowedKeys(body, allowedKeys);
    const snapshot = this.snapshotOf(files);
    const indexStatus = await this.requireIndexReady(snapshot, 'write');
    return { files, snapshot, body, indexStatus };
  }

  /** 提交清单变更并组装标签/快捷组响应。 */
  private async finishLexiconMutation(
    snapshot: ProjectSnapshot,
    indexStatus: IndexStatus,
    changed: boolean,
    nextManifest: ProjectManifest | undefined,
    extras: { tag?: Tag; group?: TagGroup },
  ): Promise<LexiconMutationResponse> {
    if (!changed || nextManifest === undefined) {
      return {
        manifest: snapshot.manifest,
        changed,
        ...extras,
        indexReady: indexStatus.indexReady,
        indexGeneration: indexStatus.indexGeneration,
      };
    }
    const committed = await this.commitAndSync({ manifest: nextManifest });
    return {
      manifest: committed.snapshot.manifest,
      changed,
      ...extras,
      indexReady: committed.indexReady,
      indexGeneration: committed.indexGeneration,
    };
  }

  /** 新增标签。 */
  createTag(rawBody: unknown): Promise<LexiconMutationResponse> {
    return this.enqueue(async () => {
      const { snapshot, body, indexStatus } = await this.prepareLexiconWrite(rawBody, [
        'name',
        'color',
        'expectedRevision',
      ]);
      const result = createTag(snapshot.manifest, {
        name: body.name as string,
        color: body.color as TagColor | undefined,
        expectedRevision: body.expectedRevision as number,
        now: this.now(),
      });
      return this.finishLexiconMutation(snapshot, indexStatus, result.changed, result.changed ? result.manifest : undefined, {
        tag: result.tag,
      });
    });
  }

  /** 标签改名。 */
  renameTag(tagIdRaw: unknown, rawBody: unknown): Promise<LexiconMutationResponse> {
    return this.enqueue(async () => {
      const tagId = readPathIdentifier(tagIdRaw, '标签标识');
      const { snapshot, body, indexStatus } = await this.prepareLexiconWrite(rawBody, [
        'name',
        'color',
        'expectedRevision',
      ]);
      const result = renameTag(snapshot.manifest, {
        tagId,
        name: body.name as string | undefined,
        color: body.color as TagColor | undefined,
        expectedRevision: body.expectedRevision as number,
        now: this.now(),
      });
      return this.finishLexiconMutation(snapshot, indexStatus, result.changed, result.changed ? result.manifest : undefined, {
        tag: result.tag,
      });
    });
  }

  /** 删除预设标签并从所有快捷组移出，不改动任何文件。 */
  deleteTag(tagIdRaw: unknown, rawBody: unknown): Promise<LexiconMutationResponse> {
    return this.enqueue(async () => {
      const tagId = readPathIdentifier(tagIdRaw, '标签标识');
      const { snapshot, body, indexStatus } = await this.prepareLexiconWrite(rawBody, ['expectedRevision']);
      const result = deleteTag(snapshot.manifest, {
        tagId,
        expectedRevision: body.expectedRevision as number,
        now: this.now(),
      });
      return this.finishLexiconMutation(snapshot, indexStatus, result.changed, result.changed ? result.manifest : undefined, {
        tag: result.tag,
      });
    });
  }

  /** 新增快捷组。 */
  createGroup(rawBody: unknown): Promise<LexiconMutationResponse> {
    return this.enqueue(async () => {
      const { snapshot, body, indexStatus } = await this.prepareLexiconWrite(rawBody, [
        'name',
        'tagIds',
        'expectedRevision',
      ]);
      const result = createGroup(snapshot.manifest, {
        name: body.name as string,
        tagIds: body.tagIds as string[] | undefined,
        expectedRevision: body.expectedRevision as number,
        now: this.now(),
      });
      return this.finishLexiconMutation(snapshot, indexStatus, result.changed, result.changed ? result.manifest : undefined, {
        group: result.group,
      });
    });
  }

  /** 快捷组改名。 */
  renameGroup(groupIdRaw: unknown, rawBody: unknown): Promise<LexiconMutationResponse> {
    return this.enqueue(async () => {
      const groupId = readPathIdentifier(groupIdRaw, '快捷组标识');
      const { snapshot, body, indexStatus } = await this.prepareLexiconWrite(rawBody, [
        'name',
        'expectedRevision',
      ]);
      const result = renameGroup(snapshot.manifest, {
        groupId,
        name: body.name as string,
        expectedRevision: body.expectedRevision as number,
        now: this.now(),
      });
      return this.finishLexiconMutation(snapshot, indexStatus, result.changed, result.changed ? result.manifest : undefined, {
        group: result.group,
      });
    });
  }

  /** 替换快捷组成员并保持给定顺序。 */
  setGroupTags(groupIdRaw: unknown, rawBody: unknown): Promise<LexiconMutationResponse> {
    return this.enqueue(async () => {
      const groupId = readPathIdentifier(groupIdRaw, '快捷组标识');
      const { snapshot, body, indexStatus } = await this.prepareLexiconWrite(rawBody, [
        'tagIds',
        'expectedRevision',
      ]);
      const result = setGroupTags(snapshot.manifest, {
        groupId,
        tagIds: body.tagIds as string[],
        expectedRevision: body.expectedRevision as number,
        now: this.now(),
      });
      return this.finishLexiconMutation(snapshot, indexStatus, result.changed, result.changed ? result.manifest : undefined, {
        group: result.group,
      });
    });
  }

  /** 按给定顺序重排全部快捷组。 */
  reorderGroups(rawBody: unknown): Promise<LexiconMutationResponse> {
    return this.enqueue(async () => {
      const { snapshot, body, indexStatus } = await this.prepareLexiconWrite(rawBody, [
        'groupIds',
        'expectedRevision',
      ]);
      const result = reorderGroups(snapshot.manifest, {
        groupIds: body.groupIds as string[],
        expectedRevision: body.expectedRevision as number,
        now: this.now(),
      });
      return this.finishLexiconMutation(snapshot, indexStatus, result.changed, result.changed ? result.manifest : undefined, {});
    });
  }

  /** 删除快捷组。 */
  deleteGroup(groupIdRaw: unknown, rawBody: unknown): Promise<LexiconMutationResponse> {
    return this.enqueue(async () => {
      const groupId = readPathIdentifier(groupIdRaw, '快捷组标识');
      const { snapshot, body, indexStatus } = await this.prepareLexiconWrite(rawBody, ['expectedRevision']);
      const result = deleteGroup(snapshot.manifest, {
        groupId,
        expectedRevision: body.expectedRevision as number,
        now: this.now(),
      });
      return this.finishLexiconMutation(snapshot, indexStatus, true, result.manifest, {
        group: result.group,
      });
    });
  }

  /** 单个文件赋标的公共运行框架：核对文件存在、执行领域函数、按需提交并同步索引。 */
  private async runFileMutation(
    fileIdRaw: unknown,
    rawBody: unknown,
    allowedKeys: readonly string[],
    execute: (
      manifest: ProjectManifest,
      file: FileMetadata,
      body: Record<string, unknown>,
      now: Date,
    ) => FileMutationResult,
  ): Promise<FileTagMutationResponse> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const fileId = readPathIdentifier(fileIdRaw, '文件标识');
      const body = expectBody(rawBody);
      assertAllowedKeys(body, allowedKeys);
      const snapshot = this.snapshotOf(files);
      const indexStatus = await this.requireIndexReady(snapshot, 'write');
      const file = snapshot.files.find((item) => item.fileId === fileId);
      if (file === undefined) {
        throw new ProjectError('NOT_FOUND', `文件不存在：${fileId}`, 404);
      }
      const outcome = execute(snapshot.manifest, file, body, this.now());
      const result = outcome.changed
        ? await this.commitAndSync({ files: [outcome.file] })
        : { snapshot, ...indexStatus };
      return {
        manifest: result.snapshot.manifest,
        manifestChanged: false,
        file: toPublicFile(outcome.file, new Set(result.snapshot.missingIds)),
        changed: outcome.changed,
        indexReady: result.indexReady,
        indexGeneration: result.indexGeneration,
      };
    });
  }

  /** 追加标签。 */
  appendFileTags(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.runFileMutation(
      fileIdRaw,
      rawBody,
      ['tags', 'expectedManifestRevision', 'expectedFileRevision'],
      (manifest, file, body, now) => assignTagsToFile(manifest, file, {
        tags: body.tags as string[],
        expectedManifestRevision: body.expectedManifestRevision as number,
        expectedFileRevision: body.expectedFileRevision as number,
        now,
      }),
    );
  }

  /** 按名称移除标签。 */
  removeFileTags(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.runFileMutation(
      fileIdRaw,
      rawBody,
      ['tags', 'expectedManifestRevision', 'expectedFileRevision'],
      (manifest, file, body, now) => removeTagsFromFile(manifest, file, {
        tags: body.tags as string[],
        expectedManifestRevision: body.expectedManifestRevision as number,
        expectedFileRevision: body.expectedFileRevision as number,
        now,
      }),
    );
  }

  /** 整体替换标签，空数组表示清空。 */
  replaceFileTags(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.runFileMutation(
      fileIdRaw,
      rawBody,
      ['tags', 'expectedManifestRevision', 'expectedFileRevision'],
      (manifest, file, body, now) => setFileTags(manifest, file, {
        tags: body.tags as string[],
        expectedManifestRevision: body.expectedManifestRevision as number,
        expectedFileRevision: body.expectedFileRevision as number,
        now,
      }),
    );
  }

  /** 修改文件备注：只核对文件修订；空备注清除字段，内容未变化时不推进修订。 */
  setFileNote(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.runFileMutation(
      fileIdRaw,
      rawBody,
      ['note', 'expectedFileRevision'],
      (manifest, file, body, now) => setFileNote(manifest, file, {
        note: body.note as string,
        expectedFileRevision: body.expectedFileRevision as number,
        now,
      }),
    );
  }

  /** 手输标签不向预设库新增条目。 */
  assignFileTagNames(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.runFileMutation(
      fileIdRaw,
      rawBody,
      ['names', 'expectedManifestRevision', 'expectedFileRevision'],
      (manifest, file, body, now) => assignTagNamesToFile(manifest, file, {
        names: body.names as string[],
        expectedManifestRevision: body.expectedManifestRevision as number,
        expectedFileRevision: body.expectedFileRevision as number,
        now,
      }),
    );
  }

  /** 按组内顺序展开名称，文件不记录组标识。 */
  assignFileGroup(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.runFileMutation(
      fileIdRaw,
      rawBody,
      ['groupId', 'expectedManifestRevision', 'expectedFileRevision'],
      (manifest, file, body, now) => assignGroupToFile(manifest, file, {
        groupId: body.groupId as string,
        expectedManifestRevision: body.expectedManifestRevision as number,
        expectedFileRevision: body.expectedFileRevision as number,
        now,
      }),
    );
  }

  /** 上传只接受文件流与项目内目标，页面无法指定要读取的本机路径。 */
  uploadFile(raw: unknown, stream: AsyncIterable<Uint8Array>, size: number): Promise<FileTagMutationResponse> {
    const body = expectBody(raw);
    assertAllowedKeys(body, ['directory', 'name']);
    const { directory, name } = body;
    if (typeof directory !== 'string' || typeof name !== 'string' || !Number.isSafeInteger(size) || size < 0) {
      throw invalidInput('上传目录、文件名或长度不合法');
    }
    return this.writeOriginal((files) => files.uploadFile(directory, name, stream, size));
  }

  /** 移动时沿用文件修订检查。 */
  moveFile(id: unknown, raw: unknown): Promise<FileTagMutationResponse> {
    const fileId = readPathIdentifier(id, '文件标识');
    const body = expectBody(raw);
    assertAllowedKeys(body, ['directory', 'expectedRevision']);
    const directory = body.directory;
    if (typeof directory !== 'string') throw invalidInput('目标目录必须为字符串');
    const revision = readExpectedFileRevision(body.expectedRevision);
    return this.writeOriginal((files) => files.moveFile(fileId, directory, revision));
  }

  /**
   * 重命名原件：只改文件名与文件元数据，保留文件标识、标签、备注与来源，成功后同步索引。
   * 请求体只接受 name 与 expectedRevision；name 是单个完整文件名，不改变所在目录。
   */
  renameFile(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.writeOriginal((files) => {
      const fileId = readPathIdentifier(fileIdRaw, '文件标识');
      const body = expectBody(rawBody);
      assertAllowedKeys(body, ['name', 'expectedRevision']);
      if (typeof body.name !== 'string') {
        throw invalidInput('文件名称必须为字符串');
      }
      const expectedRevision = readExpectedFileRevision(body.expectedRevision);
      return files.renameFile(fileId, body.name, { expectedRevision, now: this.now() });
    });
  }

  /** 原件写入统一串行，只有落盘后才更新投影。 */
  private writeOriginal(
    write: (files: ProjectFiles) => ReturnType<ProjectFiles['renameFile']>,
  ): Promise<FileTagMutationResponse> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const snapshot = this.snapshotOf(files);
      const indexStatus = await this.requireIndexReady(snapshot, 'write');
      const result = await this.withFiles(() => write(files));
      if (!result.changed) {
        return {
          manifest: snapshot.manifest,
          manifestChanged: false,
          file: toPublicFile(result.file, new Set(snapshot.missingIds)),
          changed: false,
          indexReady: indexStatus.indexReady,
          indexGeneration: indexStatus.indexGeneration,
        };
      }
      const afterWrite = this.snapshotOf(files);
      const indexAfter = await this.tryReplaceIndex(afterWrite, true);
      return {
        manifest: afterWrite.manifest,
        manifestChanged: false,
        file: toPublicFile(result.file, new Set(afterWrite.missingIds)),
        changed: true,
        indexReady: indexAfter.indexReady,
        indexGeneration: indexAfter.indexGeneration,
      };
    });
  }

  /**
   * 永久删除在线原件、逐文件元数据与缩略图缓存；缺失原件或路径冲突时拒绝，不删除元数据。
   * 请求体只接受 expectedRevision；成功后整体替换关系投影并返回被删除文件标识与索引状态。
   */
  deleteFile(fileIdRaw: unknown, rawBody: unknown): Promise<FileDeleteResponse> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const fileId = readPathIdentifier(fileIdRaw, '文件标识');
      const body = expectBody(rawBody);
      assertAllowedKeys(body, ['expectedRevision']);
      const expectedRevision = readExpectedFileRevision(body.expectedRevision);
      const snapshot = this.snapshotOf(files);
      await this.requireIndexReady(snapshot, 'write');
      const removed = await this.withFiles(() =>
        files.deleteFile(fileId, { expectedRevision }),
      );
      const afterDelete = this.snapshotOf(files);
      const indexStatus = await this.tryReplaceIndex(afterDelete, true);
      return {
        manifest: afterDelete.manifest,
        manifestChanged: false,
        fileId: removed.fileId,
        deleted: true,
        indexReady: indexStatus.indexReady,
        indexGeneration: indexStatus.indexGeneration,
      };
    });
  }

  /**
   * 只重排文件当前已有标签的先后顺序：tags 必须恰好是当前文件标签集合的一个排列，
   * 不允许新增、缺失、重复或改写写法；expectedRevision 为文件修订号，清单修订取当前快照。
   */
  reorderFileTags(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.runFileMutation(
      fileIdRaw,
      rawBody,
      ['tags', 'expectedRevision'],
      (manifest, file, body, now) => reorderFileTags(manifest, file, {
        tags: body.tags as string[],
        expectedManifestRevision: manifest.revision,
        expectedFileRevision: readExpectedFileRevision(body.expectedRevision),
        now,
      }),
    );
  }

  /** 校验标签名列表并转换为去重后的显示名；非法名称整体拒绝，不产生部分结果。 */
  private readTagDisplayNames(rawNames: unknown): string[] {
    if (!Array.isArray(rawNames)) {
      throw invalidInput('标签名列表必须为字符串数组');
    }
    const displayNames: string[] = [];
    const seenKeys = new Set<string>();
    for (const rawName of rawNames) {
      if (typeof rawName !== 'string') {
        throw invalidInput('标签名列表必须为字符串数组');
      }
      let displayName: string;
      try {
        displayName = normalizeDisplayName(rawName);
      } catch (error) {
        if (error instanceof MetadataValidationError) {
          const first = error.issues[0];
          const detail = first === undefined ? error.message : first.message;
          throw invalidInput(`标签名不合法：${detail}`);
        }
        throw error;
      }
      const nameKey = normalizeName(displayName);
      if (seenKeys.has(nameKey)) {
        continue;
      }
      seenKeys.add(nameKey);
      displayNames.push(displayName);
    }
    return displayNames;
  }

  /** 批量操作只解析一次目标；即使没有可写文件，也拒绝非法输入。 */
  private resolveBatchTarget(manifest: ProjectManifest, rawTarget: unknown): string[] {
    const target = expectObject(rawTarget, '赋标目标必须为对象');
    if (target.kind === 'names') {
      assertAllowedKeys(target, ['kind', 'names']);
      return this.readTagDisplayNames(target.names);
    }
    if (target.kind !== 'group') {
      throw invalidInput('赋标目标必须为名称列表或快捷组');
    }
    assertAllowedKeys(target, ['kind', 'groupId']);
    const groupId = readPathIdentifier(target.groupId, '快捷组标识');
    const group = manifest.groups.find((item) => item.id === groupId);
    if (!group) {
      throw new ProjectError('NOT_FOUND', '快捷组不存在', 404);
    }
    const presets = new Map(manifest.tags.map((tag) => [tag.id, tag.name]));
    return group.tagIds.map((id) => {
      const name = presets.get(id);
      if (!name) throw invalidInput('快捷组包含不存在的预设');
      return name;
    });
  }

  /** 先跳过修订冲突，再将有效变更写入同一恢复记录；整批只更新一次索引。 */
  assignBatch(rawBody: unknown): Promise<BatchAssignmentResponse> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const body = expectBody(rawBody);
      assertAllowedKeys(body, ['expectedManifestRevision', 'target', 'files', 'mode']);
      const snapshot = this.snapshotOf(files);
      const initialIndex = await this.requireIndexReady(snapshot, 'write');

      const expectedManifestRevision = body.expectedManifestRevision;
      if (
        typeof expectedManifestRevision !== 'number' ||
        !Number.isSafeInteger(expectedManifestRevision) ||
        expectedManifestRevision < 1
      ) {
        throw invalidInput('项目清单修订号必须为正整数');
      }
      if (expectedManifestRevision !== snapshot.manifest.revision) {
        throw new ProjectError('REVISION_CONFLICT', MESSAGE_REVISION_CONFLICT, 409);
      }

      const rawFiles = body.files;
      if (!Array.isArray(rawFiles)) {
        throw invalidInput('files 必须为数组');
      }
      const fileRequests: Array<{ fileId: string; expectedFileRevision: number }> = [];
      const seenFileIds = new Set<string>();
      for (const rawItem of rawFiles) {
        const item = expectObject(rawItem, 'files 数组项必须为对象');
        assertAllowedKeys(item, ['fileId', 'expectedFileRevision']);
        if (typeof item.fileId !== 'string' || item.fileId.trim() === '') {
          throw invalidInput('fileId 必须为非空字符串');
        }
        const fileId = item.fileId.trim().toLowerCase();
        if (seenFileIds.has(fileId)) {
          throw invalidInput(`文件列表包含重复的文件标识：${fileId}`);
        }
        seenFileIds.add(fileId);
        if (
          typeof item.expectedFileRevision !== 'number' ||
          !Number.isSafeInteger(item.expectedFileRevision) ||
          item.expectedFileRevision < 1
        ) {
          throw invalidInput('文件修订号必须为正整数');
        }
        fileRequests.push({ fileId, expectedFileRevision: item.expectedFileRevision });
      }

      const mode = body.mode === undefined ? 'append' : body.mode;
      if (mode !== 'append' && mode !== 'remove' && mode !== 'replace') {
        throw invalidInput('请选择追加、移除或替换标签');
      }
      const mutate = { append: assignTagsToFile, remove: removeTagsFromFile, replace: setFileTags }[mode];
      const tags = this.resolveBatchTarget(snapshot.manifest, body.target);
      const byId = new Map(snapshot.files.map((file) => [file.fileId, file]));
      const missing = new Set(snapshot.missingIds);
      const results: BatchFileResult[] = [];
      const changedFiles: FileMetadata[] = [];
      const timestamp = this.now();
      for (const request of fileRequests) {
        const file = byId.get(request.fileId);
        if (file === undefined) {
          results.push({
            fileId: request.fileId,
            status: 'conflict',
            code: 'FILE_NOT_FOUND',
            message: `文件不存在：${request.fileId}`,
          });
          continue;
        }
        let outcome: FileMutationResult;
        try {
          outcome = mutate(snapshot.manifest, file, {
            tags,
            expectedManifestRevision,
            expectedFileRevision: request.expectedFileRevision,
            now: timestamp,
          });
        } catch (error) {
          if (error instanceof TagOperationError) {
            results.push({
              fileId: request.fileId,
              status: error.code === 'REVISION_CONFLICT' ? 'conflict' : 'unprocessed',
              code: error.code,
              message: error.message,
            });
            continue;
          }
          throw error;
        }
        if (outcome.changed) changedFiles.push(outcome.file);
        results.push({
          fileId: request.fileId,
          status: 'completed',
          changed: outcome.changed,
          file: toPublicFile(outcome.file, missing),
        });
      }
      const indexStatus = changedFiles.length === 0
        ? initialIndex
        : await this.commitAndSync({ files: changedFiles });
      return {
        manifest: snapshot.manifest,
        manifestChanged: false,
        results,
        indexReady: indexStatus.indexReady,
        indexGeneration: indexStatus.indexGeneration,
      };
    });
  }

  /**
   * 在关系投影上执行条件树检索。请求体可给 `query`（条件树或 null）、可选 `space`
   * （目录范围，含自身与全部后代；省略、空串或 `/` 为根目录，返回全部文件）与可选 `untagged`
   * （true 时只返回无标签文件，与查询和目录范围取交集），并支持排序与偏移跳页。
   */
  query(rawBody: unknown): Promise<ProjectQueryResponse> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const body = expectBody(rawBody);
      assertAllowedKeys(body, [
        'query',
        'space',
        'untagged',
        'limit',
        'anchor',
        'offset',
        'sortBy',
        'sortOrder',
      ]);
      if (body.space !== undefined && typeof body.space !== 'string') {
        throw invalidInput('目录参数必须为字符串');
      }
      if (body.untagged !== undefined && typeof body.untagged !== 'boolean') {
        throw invalidInput('无标签筛选必须为布尔值');
      }
      if (this.queryView?.epoch !== files.epoch) {
        const snapshot = this.snapshotOf(files);
        this.queryView = {
          epoch: files.epoch,
          snapshot,
          fileById: new Map(snapshot.files.map((file) => [file.fileId, file])),
          missing: new Set(snapshot.missingIds),
          cache: {},
        };
      }
      const { snapshot, fileById, missing, cache } = this.queryView;
      const indexCheck = await this.requireIndexReady(snapshot, 'query');
      const projectId = snapshot.manifest.projectId;
      // 复用一致性核对同一次读取得到的检索快照，避免再读一次关系库。
      const searchSnapshot = indexCheck.searchSnapshot;
      if (searchSnapshot === null) {
        throw new ProjectError('INDEX_UNAVAILABLE', MESSAGE_INDEX_UNAVAILABLE_QUERY, 409);
      }

      const queryTree: unknown = body.query === undefined ? null : body.query;

      const page = searchFiles(searchSnapshot, {
        projectId,
        query: queryTree,
        space: body.space as string | undefined,
        untagged: body.untagged as boolean | undefined,
        limit: body.limit as number | undefined,
        anchor: body.anchor as SearchAnchor | undefined,
        offset: body.offset as number | undefined,
        sortBy: body.sortBy as SearchSortBy | undefined,
        sortOrder: body.sortOrder as SearchSortOrder | undefined,
      }, cache);

      const items: ProjectQueryItem[] = page.items.map((item: SearchResultItem) => {
        const file = fileById.get(item.fileId);
        return {
          fileId: item.fileId,
          relativePath: item.relativePath,
          fileName: fileNameOf(item.relativePath),
          directory: parentDirectoryOf(item.relativePath),
          updatedAt: item.updatedAt,
          revision: file === undefined ? null : file.revision,
          sizeBytes: file?.observation?.sizeBytes ?? null,
          modifiedAt: file?.observation?.modifiedAt ?? null,
          present: file !== undefined && !missing.has(file.fileId),
          previewable: item.previewable,
          tags: [...(file?.tags ?? [])],
        };
      });

      return {
        projectId: page.projectId,
        indexGeneration: page.indexGeneration,
        queryFingerprint: page.queryFingerprint,
        items,
        total: page.total,
        limit: page.limit,
        nextAnchor: page.nextAnchor,
      };
    });
  }

  /**
   * 受限纯文本预览：在队列内取当前快照，交给受限读取服务；不修改任何项目状态。
   * `maxBytes` 可缺省，字符串形式也可被接受并按整数解析。
   */
  preview(fileIdRaw: unknown, maxBytesRaw: unknown): Promise<TextPreview> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const fileId = readPathIdentifier(fileIdRaw, '文件标识');
      const maxBytes = readPreviewMaxBytes(maxBytesRaw);
      const snapshot = this.snapshotOf(files, fileId);
      return previewTextFile({
        root: this.root,
        projectId: snapshot.manifest.projectId,
        snapshot,
        fileId,
        maxBytes,
      });
    });
  }

  /**
   * 受限图片预览：与文本预览使用同一套项目、文件身份与安全打开校验，返回原始字节与 MIME。
   * 图片必须完整读取，超出上限时由预览服务拒绝而不是截断；不修改任何项目状态。
   */
  previewImage(fileIdRaw: unknown, maxBytesRaw: unknown): Promise<ImagePreview> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const fileId = readPathIdentifier(fileIdRaw, '文件标识');
      const maxBytes = readPreviewMaxBytes(maxBytesRaw);
      const snapshot = this.snapshotOf(files, fileId);
      return previewImageFile({
        root: this.root,
        projectId: snapshot.manifest.projectId,
        snapshot,
        fileId,
        maxBytes,
      });
    });
  }

  /**
   * 用系统默认程序打开项目内的原件。
   * 与预览共用项目、文件身份与安全路径核对，不接受客户端路径；
   * 只把打开请求交给系统，响应不包含原件绝对路径。
   */
  openFile(fileIdRaw: unknown): Promise<{ opened: true }> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const fileId = readPathIdentifier(fileIdRaw, '文件标识');
      const snapshot = this.snapshotOf(files, fileId);
      const target = await resolveProjectOriginal({
        root: this.root,
        projectId: snapshot.manifest.projectId,
        snapshot,
        fileId,
      });
      if (!canOpenDocument(target.relativePath)) {
        throw new ProjectError('CONFLICT', '仅支持用系统默认程序打开常用文档和媒体文件', 409);
      }
      try {
        await this.openPathWithSystem(target.absolutePath);
      } catch (error) {
        this.logger?.error({ fileId }, '调用系统默认程序打开原件失败');
        throw new ProjectError('CONFLICT', '无法用系统默认程序打开这个文件', 409);
      }
      return { opened: true };
    });
  }

  /**
   * 仅服务端内部使用的桌面原件解析：按当前项目快照与预览共用的安全路径核对定位原件，
   * 返回绝对路径与相对路径供桌面主进程经受限 IPC 使用；不暴露为 HTTP 路由。
   */
  resolveDesktopFile(fileIdRaw: unknown): Promise<{ absolutePath: string; relativePath: string }> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const fileId = readPathIdentifier(fileIdRaw, '文件标识');
      const snapshot = this.snapshotOf(files, fileId);
      const located = await resolveProjectOriginal({
        root: this.root,
        projectId: snapshot.manifest.projectId,
        snapshot,
        fileId,
      });
      return { absolutePath: located.absolutePath, relativePath: located.relativePath };
    });
  }

  /** 搜图缓存与项目操作共用队列及写锁，防止旧页面误清理已替换的项目。 */
  imageInventory(projectId: unknown, clear = false) {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      if (files.captureContext().projectId !== projectId) throw new ProjectError('CONFLICT', '项目已切换', 409);
      return this.withFiles(() => files.imageInventory(clear));
    });
  }

  /** 分片代次仅在本次打开的项目内有效。 */
  imagePart(epoch: unknown, part: unknown, bytes?: Buffer) {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      return this.withFiles(() => files.imagePart(epoch, part, bytes));
    });
  }

  /** 关闭项目：等待队列中的操作结束，再释放写锁；可由应用关闭钩子调用。 */
  close(): Promise<void> {
    return this.enqueue(async () => {
      const files = this.files;
      this.queryView = undefined;
      this.files = null;
      if (files !== null) {
        try {
          try {
            await this.owned?.$disconnect();
          } finally {
            this.owned = undefined;
            await files.close();
          }
        } catch {
          // 关闭失败不阻断应用退出；目录层已在内部记录不可继续使用的状态。
        }
      }
    });
  }
}
