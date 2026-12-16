/**
 * 单项目业务编排：串联目录读写、标签领域纯函数、关系投影与检索执行。
 *
 * 写入顺序固定为「先提交 JSON 事实，再替换关系投影」：ProjectFiles 提交成功即视为业务保存完成，
 * 随后调用 ProjectIndex.replace 同步关系库；索引同步失败不回滚 JSON，而是让状态带上
 * indexReady=false，并暂停后续修改与查询，直到显式调用 rebuildIndex 重建。
 * 所有操作在本实例的队列中串行执行，避免「读取快照—计算—提交」之间的并发覆盖。
 */
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

import type { PrismaClient } from '@prisma/client';
import type { QueryNode } from '@tag-haven/shared';

import {
  MetadataValidationError,
  normalizeDisplayName,
  normalizeName,
  type FileMetadata,
  type FileObservation,
  type FileSource,
  type ProjectManifest,
  type Tag,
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
  type SearchResultItem,
} from './search.js';
import {
  previewImageFile,
  previewTextFile,
  type ImagePreview,
  type TextPreview,
} from './preview.js';
import {
  TagOperationError,
  assignGroupToFile,
  assignTagNamesToFile,
  assignTagsToFile,
  createGroup,
  createTag,
  deleteGroup,
  findActiveTagByName,
  getFileActiveTagIds,
  removeTagsFromFile,
  renameGroup,
  renameTag,
  reorderGroups,
  retireTag,
  setFileTags,
  setGroupTags,
  type FileMutationResult,
} from './tags.js';

/** 请求体字段校验用的固定文案。 */
const MESSAGE_REQUEST_OBJECT = '请求体必须为对象';
const MESSAGE_INDEX_UNAVAILABLE_WRITE = '索引不可用，请先重建索引后再修改项目';
const MESSAGE_INDEX_UNAVAILABLE_QUERY = '索引不可用，请先重建索引后再查询';
const MESSAGE_INDEX_UNAVAILABLE_FILE = '索引不可用，请先重建索引后再修改项目';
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
  /** 注入的 Prisma Client；由入口创建并复用。 */
  prisma: PrismaClient;
  /** 服务端显式配置的项目根目录。 */
  root: string;
  /** 当前时间来源，缺省取系统时间；测试可注入。 */
  now?: () => Date;
  /** 内部失败日志；缺省不记录。 */
  logger?: ProjectServiceLogger;
}

/** 对前端暴露的逐文件视图：`tagIds` 只含可见的在用标签，旧停用引用不展示。 */
export interface PublicFileMetadata {
  formatVersion: number;
  projectId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  fileId: string;
  relativePath: string;
  tagIds: string[];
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
  /** 最新项目清单，包含全部标签（含已停用）与快捷组。 */
  manifest: ProjectManifest;
  /** 逐文件视图，`tagIds` 仅含在用标签。 */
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
  /** 本次操作是否改动了清单（例如按名称新建了标签）。 */
  manifestChanged: boolean;
  file: PublicFileMetadata;
  /** 文件元数据是否发生变化（修订号是否推进）。 */
  changed: boolean;
  /** 按标签名赋标时返回涉及的在用标签，其他操作不出现该字段。 */
  tags?: Tag[];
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
  manifestChanged: boolean;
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
  tagIds: string[];
  tags: Array<{ id: string; name: string }>;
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

/** 单个文件赋标的内部执行结果。 */
interface FileMutationExecution {
  outcome: FileMutationResult;
  manifest: ProjectManifest;
  manifestChanged: boolean;
  tags?: Tag[];
}

/** 批量赋标解析后的目标标签集合。 */
interface ResolvedBatchTarget {
  tagIds: Set<string>;
  /** 为 true 表示本次批量新建了词典项，需要先单独提交清单。 */
  manifestChangedDuringResolve: boolean;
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

/** 由文件集合推导空间（目录）列表；根目录的显示名取项目名。 */
function deriveSpaces(manifest: ProjectManifest, files: readonly FileMetadata[]): ProjectSpaceEntry[] {
  const directoryPaths = new Set<string>(['']);
  for (const file of files) {
    let current = parentDirectoryOf(file.relativePath);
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

/** 把逐文件文档转换为对外视图：隐藏已停用标签的旧引用并附上原件在线状态。 */
function toPublicFile(
  file: FileMetadata,
  manifest: ProjectManifest,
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
    tagIds: getFileActiveTagIds(manifest, file),
    present: !missingIds.has(file.fileId),
  };
  if (file.observation !== undefined) {
    publicFile.observation = file.observation;
  }
  if (file.source !== undefined) {
    publicFile.source = file.source;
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
  private readonly index: ProjectIndex;
  private files: ProjectFiles | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: ProjectServiceOptions) {
    this.root = options.root;
    this.now = options.now ?? ((): Date => new Date());
    this.logger = options.logger;
    this.index = new ProjectIndex(options.prisma);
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
      this.files = await ProjectFiles.open(this.root);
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
  private snapshotOf(files: ProjectFiles): ProjectSnapshot {
    try {
      return files.snapshot;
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
  private async inspectIndex(snapshot: ProjectSnapshot): Promise<IndexCheck> {
    let inspection;
    try {
      inspection = await this.index.inspect(snapshot);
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
    const status = await this.inspectIndex(snapshot);
    if (!status.indexReady) {
      const message =
        purpose === 'query' ? MESSAGE_INDEX_UNAVAILABLE_QUERY : MESSAGE_INDEX_UNAVAILABLE_WRITE;
      throw new ProjectError('INDEX_UNAVAILABLE', message, 409);
    }
    return status;
  }

  /** 按当前快照整体替换关系投影；失败只记日志并返回不可用状态，不回滚已提交 JSON。 */
  private async tryReplaceIndex(snapshot: ProjectSnapshot): Promise<IndexStatus> {
    try {
      const result = await this.index.replace(snapshot);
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
    const indexStatus = await this.tryReplaceIndex(result.snapshot);
    return { snapshot: result.snapshot, ...indexStatus };
  }

  /** 组合已初始化项目的完整状态响应。 */
  private async buildState(files: ProjectFiles): Promise<ProjectStateReady> {
    const snapshot = this.snapshotOf(files);
    const indexStatus = await this.inspectIndex(snapshot);
    const missing = new Set(snapshot.missingIds);
    return {
      status: 'ready',
      indexReady: indexStatus.indexReady,
      indexGeneration: indexStatus.indexGeneration,
      manifest: snapshot.manifest,
      files: snapshot.files.map((file) => toPublicFile(file, snapshot.manifest, missing)),
      missingIds: [...snapshot.missingIds],
      spaces: deriveSpaces(snapshot.manifest, snapshot.files),
    };
  }

  /** 读取当前状态：未初始化与已初始化分别返回不同状态。 */
  getState(): Promise<ProjectState> {
    return this.enqueue(async () => {
      const files = await this.ensureOpened();
      if (files === null) {
        return { status: 'uninitialized' } satisfies ProjectStateUninitialized;
      }
      return this.buildState(files);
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
      this.files = files;
      const snapshot = this.snapshotOf(files);
      await this.tryReplaceIndex(snapshot);
      return this.buildState(files);
    });
  }

  /** 重新扫描原件并更新缺失标记，再同步索引状态；未初始化时返回未初始化状态。 */
  refresh(): Promise<ProjectState> {
    return this.enqueue(async () => {
      const files = await this.ensureOpened();
      if (files === null) {
        return { status: 'uninitialized' } satisfies ProjectStateUninitialized;
      }
      const snapshot = await this.withFiles(() => files.refresh());
      await this.tryReplaceIndex(snapshot);
      return this.buildState(files);
    });
  }

  /** 列出未纳管的新原件与缺少原件的文件标识；扫描同时刷新缺失标记并同步索引。 */
  getCandidates(): Promise<ProjectCandidatesResponse> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const candidates = await this.withFiles(() => files.scanCandidates());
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
      assertAllowedKeys(body, ['relativePath', 'confirm', 'tagIds']);
      const snapshot = this.snapshotOf(files);
      await this.requireIndexReady(snapshot, 'write');
      const adopted = await this.withFiles(() =>
        files.adoptFile(body.relativePath as string, {
          confirm: body.confirm === true,
          tagIds: body.tagIds as string[] | undefined,
        }),
      );
      const afterAdopt = this.snapshotOf(files);
      await this.tryReplaceIndex(afterAdopt);
      const state = await this.buildState(files);
      const missing = new Set(state.missingIds);
      return { state, file: toPublicFile(adopted, state.manifest, missing) };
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
      await this.tryReplaceIndex(afterRebind);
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
        'expectedRevision',
      ]);
      const result = createTag(snapshot.manifest, {
        name: body.name as string,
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
        'expectedRevision',
      ]);
      const result = renameTag(snapshot.manifest, {
        tagId,
        name: body.name as string,
        expectedRevision: body.expectedRevision as number,
        now: this.now(),
      });
      return this.finishLexiconMutation(snapshot, indexStatus, result.changed, result.changed ? result.manifest : undefined, {
        tag: result.tag,
      });
    });
  }

  /** 停用标签：保留词典项并移出所有快捷组；文件旧引用保留，读取时隐藏。 */
  retireTag(tagIdRaw: unknown, rawBody: unknown): Promise<LexiconMutationResponse> {
    return this.enqueue(async () => {
      const tagId = readPathIdentifier(tagIdRaw, '标签标识');
      const { snapshot, body, indexStatus } = await this.prepareLexiconWrite(rawBody, ['expectedRevision']);
      const result = retireTag(snapshot.manifest, {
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
    ) => FileMutationExecution,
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
      const executed = execute(snapshot.manifest, file, body, this.now());
      const extraTags = executed.tags === undefined ? {} : { tags: executed.tags };
      if (!executed.outcome.changed && !executed.manifestChanged) {
        const missing = new Set(snapshot.missingIds);
        return {
          manifest: snapshot.manifest,
          manifestChanged: false,
          file: toPublicFile(file, snapshot.manifest, missing),
          changed: false,
          ...extraTags,
          indexReady: indexStatus.indexReady,
          indexGeneration: indexStatus.indexGeneration,
        };
      }
      const request: ProjectCommitRequest = {};
      if (executed.manifestChanged) {
        request.manifest = executed.manifest;
      }
      if (executed.outcome.changed) {
        request.files = [executed.outcome.file];
      }
      const committed = await this.commitAndSync(request);
      const finalSnapshot = committed.snapshot;
      const updatedFile = finalSnapshot.files.find((item) => item.fileId === fileId) ?? executed.outcome.file;
      const missing = new Set(finalSnapshot.missingIds);
      return {
        manifest: finalSnapshot.manifest,
        manifestChanged: executed.manifestChanged,
        file: toPublicFile(updatedFile, finalSnapshot.manifest, missing),
        changed: executed.outcome.changed,
        ...extraTags,
        indexReady: committed.indexReady,
        indexGeneration: committed.indexGeneration,
      };
    });
  }

  /** 向文件追加标签。 */
  appendFileTags(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.runFileMutation(
      fileIdRaw,
      rawBody,
      ['tagIds', 'expectedManifestRevision', 'expectedFileRevision'],
      (manifest, file, body, now) => ({
        outcome: assignTagsToFile(manifest, file, {
          tagIds: body.tagIds as string[],
          expectedManifestRevision: body.expectedManifestRevision as number,
          expectedFileRevision: body.expectedFileRevision as number,
          now,
        }),
        manifest,
        manifestChanged: false,
      }),
    );
  }

  /** 从文件移除标签。 */
  removeFileTags(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.runFileMutation(
      fileIdRaw,
      rawBody,
      ['tagIds', 'expectedManifestRevision', 'expectedFileRevision'],
      (manifest, file, body, now) => ({
        outcome: removeTagsFromFile(manifest, file, {
          tagIds: body.tagIds as string[],
          expectedManifestRevision: body.expectedManifestRevision as number,
          expectedFileRevision: body.expectedFileRevision as number,
          now,
        }),
        manifest,
        manifestChanged: false,
      }),
    );
  }

  /** 用给定在用标签集合整体替换文件标签。 */
  replaceFileTags(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.runFileMutation(
      fileIdRaw,
      rawBody,
      ['tagIds', 'expectedManifestRevision', 'expectedFileRevision'],
      (manifest, file, body, now) => ({
        outcome: setFileTags(manifest, file, {
          tagIds: body.tagIds as string[],
          expectedManifestRevision: body.expectedManifestRevision as number,
          expectedFileRevision: body.expectedFileRevision as number,
          now,
        }),
        manifest,
        manifestChanged: false,
      }),
    );
  }

  /** 按标签名给文件赋标：同名在用标签复用，缺失名称新建并单独推进清单修订。 */
  assignFileTagNames(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.runFileMutation(
      fileIdRaw,
      rawBody,
      ['names', 'expectedManifestRevision', 'expectedFileRevision'],
      (manifest, file, body, now) => {
        const result = assignTagNamesToFile(manifest, file, {
          names: body.names as string[],
          expectedManifestRevision: body.expectedManifestRevision as number,
          expectedFileRevision: body.expectedFileRevision as number,
          now,
        });
        return {
          outcome: { file: result.file, changed: result.fileChanged },
          manifest: result.manifest,
          manifestChanged: result.manifestChanged,
          tags: result.tags,
        };
      },
    );
  }

  /** 按快捷组给文件赋标：组内标签展开为独立标签写入，后续组变化不影响已有赋标。 */
  assignFileGroup(fileIdRaw: unknown, rawBody: unknown): Promise<FileTagMutationResponse> {
    return this.runFileMutation(
      fileIdRaw,
      rawBody,
      ['groupId', 'expectedManifestRevision', 'expectedFileRevision'],
      (manifest, file, body, now) => ({
        outcome: assignGroupToFile(manifest, file, {
          groupId: body.groupId as string,
          expectedManifestRevision: body.expectedManifestRevision as number,
          expectedFileRevision: body.expectedFileRevision as number,
          now,
        }),
        manifest,
        manifestChanged: false,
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

  /** 把批量赋标的目标解析为在用标签标识集合；按名称赋标时顺带在内存中规划新标签。 */
  private resolveBatchTarget(
    manifest: ProjectManifest,
    rawTarget: unknown,
  ): { target: ResolvedBatchTarget; nextManifest: ProjectManifest; targetTagIds: string[] } {
    const target = expectObject(rawTarget, '赋标目标必须为对象');
    const kind = target.kind;
    if (kind === 'tags') {
      assertAllowedKeys(target, ['kind', 'tagIds']);
      const rawTagIds = target.tagIds;
      if (!Array.isArray(rawTagIds)) {
        throw invalidInput('tagIds 必须为字符串数组');
      }
      const tagIds = new Set<string>();
      for (const rawTagId of rawTagIds) {
        if (typeof rawTagId !== 'string' || rawTagId.trim() === '') {
          throw invalidInput('tagIds 必须为非空字符串数组');
        }
        const tagId = rawTagId.trim().toLowerCase();
        const tag = manifest.tags.find((item) => item.id === tagId);
        if (tag === undefined) {
          throw new ProjectError('NOT_FOUND', `标签不存在：${tagId}`, 404);
        }
        if (tag.retired) {
          throw new TagOperationError('TAG_RETIRED', `标签「${tag.name}」已停用，不能用于新的操作`);
        }
        tagIds.add(tag.id);
      }
      return {
        target: { tagIds, manifestChangedDuringResolve: false },
        nextManifest: manifest,
        targetTagIds: [...tagIds],
      };
    }
    if (kind === 'group') {
      assertAllowedKeys(target, ['kind', 'groupId']);
      if (typeof target.groupId !== 'string' || target.groupId.trim() === '') {
        throw invalidInput('快捷组标识必须为非空字符串');
      }
      const groupId = target.groupId.trim().toLowerCase();
      const group = manifest.groups.find((item) => item.id === groupId);
      if (group === undefined) {
        throw new ProjectError('NOT_FOUND', `快捷组不存在：${groupId}`, 404);
      }
      const activeIds = new Set(manifest.tags.filter((tag) => !tag.retired).map((tag) => tag.id));
      const tagIds = group.tagIds.filter((id) => activeIds.has(id));
      return {
        target: { tagIds: new Set(tagIds), manifestChangedDuringResolve: false },
        nextManifest: manifest,
        targetTagIds: tagIds,
      };
    }
    if (kind === 'names') {
      assertAllowedKeys(target, ['kind', 'names']);
      const displayNames = this.readTagDisplayNames(target.names);
      const createdTags: Tag[] = [];
      const tagIds = new Set<string>();
      const timestamp = this.now();
      for (const displayName of displayNames) {
        const existing = findActiveTagByName(manifest, displayName);
        if (existing !== undefined) {
          tagIds.add(existing.id);
          continue;
        }
        // 同一批新增的标签算作清单的一次内容变化，只推进一个修订号。
        const created: Tag = { id: randomUUID(), name: displayName, retired: false };
        createdTags.push(created);
        tagIds.add(created.id);
      }
      const manifestChanged = createdTags.length > 0;
      const nextManifest: ProjectManifest = manifestChanged
        ? {
            ...manifest,
            revision: manifest.revision + 1,
            updatedAt: timestamp.toISOString(),
            tags: [...manifest.tags, ...createdTags],
          }
        : manifest;
      return {
        target: { tagIds, manifestChangedDuringResolve: manifestChanged },
        nextManifest,
        targetTagIds: [...tagIds],
      };
    }
    throw invalidInput('赋标目标的 kind 必须为 tags、names 或 group');
  }

  /**
   * 批量赋标：先核对清单修订与目标合法性；按名称新建的词典项先单独保存，
   * 再逐个文件提交并逐次同步索引。每个文件独立给出 completed/conflict/unprocessed，
   * 不承诺整批原子成功；索引同步失败后剩余文件标记为 unprocessed。
   */
  assignBatch(rawBody: unknown): Promise<BatchAssignmentResponse> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const body = expectBody(rawBody);
      assertAllowedKeys(body, ['expectedManifestRevision', 'target', 'files']);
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

      const resolved = this.resolveBatchTarget(snapshot.manifest, body.target);
      let workingManifest = resolved.nextManifest;
      const manifestChanged = resolved.target.manifestChangedDuringResolve;
      const targetTagIds = resolved.targetTagIds;
      const results: BatchFileResult[] = [];
      let indexStatus: IndexStatus = initialIndex;

      if (manifestChanged) {
        const committed = await this.commitAndSync({ manifest: workingManifest });
        workingManifest = committed.snapshot.manifest;
        indexStatus = { indexReady: committed.indexReady, indexGeneration: committed.indexGeneration };
        if (!committed.indexReady) {
          for (const request of fileRequests) {
            results.push({
              fileId: request.fileId,
              status: 'unprocessed',
              code: 'INDEX_UNAVAILABLE',
              message: MESSAGE_INDEX_UNAVAILABLE_FILE,
            });
          }
          return {
            manifest: committed.snapshot.manifest,
            manifestChanged: true,
            results,
            indexReady: indexStatus.indexReady,
            indexGeneration: indexStatus.indexGeneration,
          };
        }
      }

      const timestamp = this.now();
      for (let index = 0; index < fileRequests.length; index += 1) {
        const request = fileRequests[index];
        if (request === undefined) {
          continue;
        }
        const currentSnapshot = this.snapshotOf(files);
        const file = currentSnapshot.files.find((item) => item.fileId === request.fileId);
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
          outcome = assignTagsToFile(workingManifest, file, {
            tagIds: targetTagIds,
            expectedManifestRevision: workingManifest.revision,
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
        if (!outcome.changed) {
          const missing = new Set(currentSnapshot.missingIds);
          results.push({
            fileId: request.fileId,
            status: 'completed',
            changed: false,
            file: toPublicFile(file, workingManifest, missing),
          });
          continue;
        }
        try {
          const committed = await this.commitAndSync({ files: [outcome.file] });
          const finalSnapshot = committed.snapshot;
          workingManifest = finalSnapshot.manifest;
          indexStatus = { indexReady: committed.indexReady, indexGeneration: committed.indexGeneration };
          const updatedFile =
            finalSnapshot.files.find((item) => item.fileId === request.fileId) ?? outcome.file;
          const missing = new Set(finalSnapshot.missingIds);
          results.push({
            fileId: request.fileId,
            status: 'completed',
            changed: true,
            file: toPublicFile(updatedFile, workingManifest, missing),
          });
          if (!committed.indexReady) {
            for (const remaining of fileRequests.slice(index + 1)) {
              results.push({
                fileId: remaining.fileId,
                status: 'unprocessed',
                code: 'INDEX_UNAVAILABLE',
                message: MESSAGE_INDEX_UNAVAILABLE_FILE,
              });
            }
            break;
          }
        } catch (error) {
          const mapped = mapProjectFilesError(error);
          if (mapped instanceof ProjectError && mapped.statusCode >= 400 && mapped.statusCode < 500) {
            results.push({
              fileId: request.fileId,
              status: 'conflict',
              code: mapped.code,
              message: mapped.message,
            });
            continue;
          }
          this.logger?.error({ err: error }, '批量赋标提交失败');
          results.push({
            fileId: request.fileId,
            status: 'unprocessed',
            code: 'COMMIT_FAILED',
            message: '文件保存失败，请稍后重试',
          });
        }
      }

      return {
        manifest: workingManifest,
        manifestChanged,
        results,
        indexReady: indexStatus.indexReady,
        indexGeneration: indexStatus.indexGeneration,
      };
    });
  }

  /**
   * 在关系投影上执行条件树检索。请求体可给 `query`（条件树或 null）与可选 `space`
   * （空间路径）；`space` 由服务端附加为必须同时满足的条件，然后重新校验完整条件树。
   */
  query(rawBody: unknown): Promise<ProjectQueryResponse> {
    return this.enqueue(async () => {
      const files = await this.requireOpened();
      const body = expectBody(rawBody);
      assertAllowedKeys(body, ['query', 'space', 'limit', 'anchor']);
      if (body.space !== undefined && typeof body.space !== 'string') {
        throw invalidInput('空间参数必须为字符串');
      }
      const snapshot = this.snapshotOf(files);
      const indexCheck = await this.requireIndexReady(snapshot, 'query');
      const projectId = snapshot.manifest.projectId;
      // 复用一致性核对同一次读取得到的检索快照，避免再读一次关系库。
      const searchSnapshot = indexCheck.searchSnapshot;
      if (searchSnapshot === null) {
        throw new ProjectError('INDEX_UNAVAILABLE', MESSAGE_INDEX_UNAVAILABLE_QUERY, 409);
      }

      let queryTree: unknown = body.query === undefined ? null : body.query;
      if (body.space !== undefined) {
        const spaceNode: QueryNode = { kind: 'space', value: body.space };
        if (queryTree === null) {
          queryTree = spaceNode;
        } else {
          queryTree = { kind: 'and', children: [spaceNode, queryTree as QueryNode] } satisfies QueryNode;
        }
      }

      const page = searchFiles(searchSnapshot, {
        projectId,
        query: queryTree,
        limit: body.limit as number | undefined,
        anchor: body.anchor as SearchAnchor | undefined,
      });

      const missing = new Set(snapshot.missingIds);
      const fileById = new Map(snapshot.files.map((file) => [file.fileId, file]));
      const activeTagNames = new Map(
        snapshot.manifest.tags.filter((tag) => !tag.retired).map((tag) => [tag.id, tag.name]),
      );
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
          tagIds: [...item.tagIds],
          tags: item.tagIds.map((tagId) => ({ id: tagId, name: activeTagNames.get(tagId) ?? '' })),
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
      const snapshot = this.snapshotOf(files);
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
      const snapshot = this.snapshotOf(files);
      return previewImageFile({
        root: this.root,
        projectId: snapshot.manifest.projectId,
        snapshot,
        fileId,
        maxBytes,
      });
    });
  }

  /** 关闭项目：等待队列中的操作结束，再释放写锁；可由应用关闭钩子调用。 */
  close(): Promise<void> {
    return this.enqueue(async () => {
      const files = this.files;
      this.files = null;
      if (files !== null) {
        try {
          await files.close();
        } catch {
          // 关闭失败不阻断应用退出；目录层已在内部记录不可继续使用的状态。
        }
      }
    });
  }
}
