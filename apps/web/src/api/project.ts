/**
 * 项目接口的请求与响应类型，以及按次指定项目根的请求函数。
 *
 * 类型与 `apps/server/src/services/project.ts` 的对外响应保持一致；前端只做展示，
 * 不复制服务端的校验、排序与分页规则。所有请求都经 `requestApi` 解析基址，
 * 再由 `withProjectClient` 附加客户端标识与可选的绝对路径项目根；不设置任何全局凭据。
 */
import axios, { type AxiosRequestConfig } from 'axios';
import type { MaintenanceProgress } from '@tag-haven/shared';
import { ApiNotReadyError, requestApi, withProjectClient } from './client';
import { t } from '../i18n';

/** 项目接口在 API 基址下的路径前缀。 */
const PROJECT_PREFIX = '/project';

/** 预览读取的字节上限；与服务端默认值一致。 */
export const PREVIEW_MAX_BYTES = 262_144;

/** 后端表示不支持该媒体类型的状态码。 */
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;

/** 主色和已计算的两套主题结果，随项目一起保存。 */
export interface TagColor {
  base: string;
  light: { bg: string; fg: string };
  dark: { bg: string; fg: string };
}

/** 标签。 */
export interface ProjectTag {
  color?: TagColor;
  /** 标签标识。 */
  id: string;
  /** 显示名。 */
  name: string;
}

/** 快捷组。 */
export interface ProjectGroup {
  /** 组标识。 */
  id: string;
  /** 组显示名。 */
  name: string;
  /** 组成员标签标识，数组顺序即组内顺序。 */
  tagIds: string[];
}

/** 项目清单。 */
export interface ProjectManifest {
  /** 格式代次。 */
  formatVersion: number;
  /** 项目标识。 */
  projectId: string;
  /** 清单修订号；写入请求要带它做并发校验。 */
  revision: number;
  /** 创建时间。 */
  createdAt: string;
  /** 更新时间。 */
  updatedAt: string;
  /** 项目显示名。 */
  name: string;
  /** 全部预设标签。 */
  tags: ProjectTag[];
  /** 全部快捷组。 */
  groups: ProjectGroup[];
}

/** 原件观察值；`sizeBytes` 是十进制字符串。 */
export interface FileObservation {
  /** 原件大小，字节。 */
  sizeBytes: string;
  /** 原件修改时间。 */
  modifiedAt: string;
  /** 内容摘要。 */
  sha256?: string;
}

/** 网页采集来源。 */
export interface FileSource {
  /** 采集标识。 */
  captureId: string;
  /** 页面标题。 */
  title: string;
  /** 去凭据的地址。 */
  url: string;
  /** 采集时间。 */
  capturedAt: string;
}

/** 逐文件视图直接包含标签文本。 */
export interface PublicFile {
  /** 文件独立备注，旧文档可以没有此字段。 */
  note?: string;
  /** 格式代次。 */
  formatVersion: number;
  /** 项目标识。 */
  projectId: string;
  /** 文件修订号；写入请求要带它做并发校验。 */
  revision: number;
  /** 创建时间。 */
  createdAt: string;
  /** 业务更新时间。 */
  updatedAt: string;
  /** 文件标识。 */
  fileId: string;
  /** 相对文件根的完整路径。 */
  relativePath: string;
  /** 文件自己的标签名称。 */
  tags: string[];
  /** 原件观察值。 */
  observation?: FileObservation;
  /** 采集来源。 */
  source?: FileSource;
  /** 原件当前是否在线。 */
  present: boolean;
}

/** 目录条目。 */
export interface SpaceEntry {
  /** 相对目录路径；根为空串。 */
  path: string;
  /** 父目录；根为 null。 */
  parentPath: string | null;
  /** 显示名；根为项目名。 */
  name: string;
}

/** 未初始化状态。 */
export interface ProjectStateUninitialized {
  /** 固定值。 */
  status: 'uninitialized';
}

/** 已初始化状态。 */
export interface ProjectStateReady {
  /** 固定值。 */
  status: 'ready';
  /** 关系投影是否与 JSON 事实同代。 */
  indexReady: boolean;
  /** 索引代次；没有投影时为 null。 */
  indexGeneration: number | null;
  /** 最新项目清单。 */
  manifest: ProjectManifest;
  /** 逐文件视图。 */
  files: PublicFile[];
  /** 缺少原件的文件标识。 */
  missingIds: string[];
  /** 目录列表。 */
  spaces: SpaceEntry[];
}

/** 项目状态。 */
export type ProjectState = ProjectStateUninitialized | ProjectStateReady;

/** 标签与快捷组写入响应。 */
export interface LexiconMutationResponse {
  /** 最新清单。 */
  manifest: ProjectManifest;
  /** 是否发生变化。 */
  changed: boolean;
  /** 涉及的标签。 */
  tag?: ProjectTag;
  /** 涉及的快捷组。 */
  group?: ProjectGroup;
  /** 索引是否可用。 */
  indexReady: boolean;
  /** 索引代次。 */
  indexGeneration: number | null;
}

/** 单文件赋标响应。 */
export interface FileTagMutationResponse {
  /** 最新清单。 */
  manifest: ProjectManifest;
  /** 写文件标签不修改预设。 */
  manifestChanged: false;
  /** 最新文件视图。 */
  file: PublicFile;
  /** 文件是否变化。 */
  changed: boolean;
  /** 索引是否可用。 */
  indexReady: boolean;
  /** 索引代次。 */
  indexGeneration: number | null;
}

/** 批量赋标的单个文件结果。 */
export interface BatchFileResult {
  /** 文件标识。 */
  fileId: string;
  /** 处理状态。 */
  status: 'completed' | 'conflict' | 'unprocessed';
  /** 文件是否变化。 */
  changed?: boolean;
  /** 失败类别。 */
  code?: string;
  /** 失败原因。 */
  message?: string;
  /** 最新文件视图。 */
  file?: PublicFile;
}

/** 批量赋标响应。 */
export interface BatchAssignmentResponse {
  /** 最新清单。 */
  manifest: ProjectManifest;
  /** 写文件标签不修改预设。 */
  manifestChanged: false;
  /** 逐文件结果。 */
  results: BatchFileResult[];
  /** 索引是否可用。 */
  indexReady: boolean;
  /** 索引代次。 */
  indexGeneration: number | null;
}

/** 查询结果里的单个文件。 */
export interface ProjectQueryItem {
  /** 文件标识。 */
  fileId: string;
  /** 相对路径。 */
  relativePath: string;
  /** 文件名。 */
  fileName: string;
  /** 所在目录；根为空串。 */
  directory: string;
  /** 业务更新时间。 */
  updatedAt: string;
  /** 文件修订号。 */
  revision: number | null;
  /** 原件大小；未知时为 null。 */
  sizeBytes: string | null;
  /** 原件修改时间；未知时为 null。 */
  modifiedAt: string | null;
  /** 原件是否在线。 */
  present: boolean;
  /** 是否可预览。 */
  previewable: boolean;
  /** 标签显示名。 */
  tags: string[];
}

/** 翻页锚点。 */
export interface SearchAnchor {
  /** 项目标识。 */
  projectId: string;
  /** 查询条件指纹。 */
  queryFingerprint: string;
  /** 索引代次。 */
  indexGeneration: number;
  /** 上一页最后一项的业务更新时间。 */
  updatedAt: string;
  /** 上一页最后一项的文件标识。 */
  fileId: string;
}

/** 查询响应。 */
export interface ProjectQueryResponse {
  /** 项目标识。 */
  projectId: string;
  /** 索引代次。 */
  indexGeneration: number;
  /** 查询条件指纹。 */
  queryFingerprint: string;
  /** 当前页文件。 */
  items: ProjectQueryItem[];
  /** 满足条件的总数。 */
  total: number;
  /** 实际使用的分页条数。 */
  limit: number;
  /** 下一页锚点；没有更多时为 null。 */
  nextAnchor: SearchAnchor | null;
}

/** 纳管响应。 */
export interface AdoptResponse {
  /** 最新项目状态。 */
  state: ProjectStateReady;
  /** 新纳管的文件。 */
  file: PublicFile;
}

/** 候选差异响应。 */
export interface CandidatesResponse {
  /** 未纳管的新原件路径。 */
  newPaths: string[];
  /** 缺少原件的文件标识。 */
  missingIds: string[];
  /** 索引是否可用。 */
  indexReady: boolean;
  /** 索引代次。 */
  indexGeneration: number | null;
}

/** 受限纯文本预览。 */
export interface TextPreview {
  /** 文件标识。 */
  fileId: string;
  /** 相对路径。 */
  relativePath: string;
  /** 纯文本内容。 */
  text: string;
  /** 是否被截断。 */
  truncated: boolean;
  /** 实际使用的字节上限。 */
  maxBytes: number;
}

/** 批量赋标目标。 */
export type BatchTarget =
  | { kind: 'names'; names: string[] }
  | { kind: 'group'; groupId: string };

/** 项目请求失败：带状态码与中文原因。 */
export class ProjectRequestError extends Error {
  /** HTTP 状态码；连不上后端时为 0。 */
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'ProjectRequestError';
    this.statusCode = statusCode;
  }
}

/** 后端返回的错误体形状。 */
interface ErrorBody {
  /** 状态码。 */
  statusCode?: unknown;
  /** 中文原因。 */
  message?: unknown;
}

/**
 * 从错误响应里取中文原因。
 * 文本接口的错误体是 JSON 对象；图片接口按二进制读取，错误体是 `Blob`，
 * 这里把 `Blob` 里的统一 JSON 错误体读出来，避免只剩一个状态码。
 */
async function readErrorBody(data: unknown): Promise<ErrorBody> {
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    try {
      const text = await data.text();
      if (text === '') {
        return {};
      }
      const parsed: unknown = JSON.parse(text);
      return typeof parsed === 'object' && parsed !== null ? (parsed as ErrorBody) : {};
    } catch {
      return {};
    }
  }
  return typeof data === 'object' && data !== null ? (data as ErrorBody) : {};
}

/** 把请求异常转换为带状态码的项目请求错误；桌面端未就绪错误原样抛出。 */
async function toProjectError(error: unknown): Promise<unknown> {
  if (error instanceof ApiNotReadyError) {
    return error;
  }
  if (axios.isAxiosError(error)) {
    const response = error.response;
    if (response === undefined) {
      const timedOut = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT';
      return new ProjectRequestError(0, t(timedOut ? 'api.timeout' : 'api.connectFailed'));
    }
    const body = await readErrorBody(response.data);
    const message =
      typeof body.message === 'string' && body.message !== ''
        ? body.message
        : t('api.requestFailed', { status: response.status });
    return new ProjectRequestError(response.status, message);
  }
  return new ProjectRequestError(0, error instanceof Error ? error.message : String(error));
}

/**
 * 发一次项目请求；`projectRoot` 为 null 时使用后端配置的默认项目根。
 * 失败时抛出 `ProjectRequestError` 或 `ApiNotReadyError`。
 */
async function send<T>(
  config: AxiosRequestConfig,
  projectRoot: string | null,
): Promise<T> {
  try {
    const { data } = await requestApi<T>(withProjectClient(config, projectRoot));
    return data;
  } catch (error) {
    throw await toProjectError(error);
  }
}

/** 扫描和磁盘写入耗时由文件数量决定，等待后端确认完成或终止。 */
const NO_TIMEOUT = 0;

/** 查询或请求终止同一项目中的维护任务。 */
export function maintenanceProgress(root: string | null, taskId: string, stop = false) {
  return send<{ progress: MaintenanceProgress | null }>({
    method: stop ? 'POST' : 'GET',
    url: PROJECT_PREFIX + (stop ? '/maintenance/stop' : '/maintenance/progress'),
    params: { taskId },
    ...(stop ? { data: {} } : {}),
  }, root);
}

/** 读取项目状态。 */
export function fetchProjectState(projectRoot: string | null): Promise<ProjectState> {
  return send<ProjectState>({ method: 'GET', timeout: NO_TIMEOUT, url: `${PROJECT_PREFIX}/state` }, projectRoot);
}

/** 显式初始化空项目。 */
export function initializeProject(projectRoot: string | null, name: string): Promise<ProjectState> {
  return send<ProjectState>(
    { method: 'POST', url: `${PROJECT_PREFIX}/initialize`, data: { name } },
    projectRoot,
  );
}

/** 重新扫描原件并同步索引。 */
export function refreshProject(projectRoot: string | null, taskId?: string): Promise<ProjectState> {
  return send<ProjectState>(
    {
      method: 'POST',
      timeout: NO_TIMEOUT,
      params: { taskId },
      url: `${PROJECT_PREFIX}/refresh`,
      // 发送空 JSON 对象，避免 axios 对无请求体的 POST 填上表单类型而被后端以 415 拒绝。
      data: {},
    },
    projectRoot,
  );
}

/** 列出未纳管原件与缺失文件。 */
export function fetchCandidates(projectRoot: string | null, taskId?: string): Promise<CandidatesResponse> {
  return send<CandidatesResponse>({ method: 'GET', timeout: NO_TIMEOUT, params: { taskId }, url: `${PROJECT_PREFIX}/candidates` }, projectRoot);
}

/** 显式确认纳管一个原件。 */
export function adoptFile(projectRoot: string | null, relativePath: string): Promise<AdoptResponse> {
  return send<AdoptResponse>(
    {
      method: 'POST',
      timeout: NO_TIMEOUT,
      url: `${PROJECT_PREFIX}/adopt`,
      data: { relativePath, confirm: true },
    },
    projectRoot,
  );
}

/** 仅纳入本次明确勾选的原件。 */
export function adoptFiles(root: string | null, relativePaths: string[], taskId?: string) {
  return send<{ state: ProjectStateReady }>({
    timeout: NO_TIMEOUT, params: { taskId },
    method: 'POST', url: `${PROJECT_PREFIX}/adopt-batch`, data: { relativePaths, confirm: true },
  }, root);
}

/** 在文件根下新增真实目录。 */
export function createSpace(root: string | null, path: string) {
  return send<ProjectStateReady>({ method: 'POST', url: `${PROJECT_PREFIX}/spaces`, data: { path } }, root);
}

/** 以文件修订号保护备注，空字符串清除。 */
export function updateNote(root: string | null, file: PublicFile, note: string) {
  return send<FileTagMutationResponse>({
    method: 'PATCH', url: `${PROJECT_PREFIX}/files/${encodeURIComponent(file.fileId)}/note`,
    data: { note, expectedFileRevision: file.revision },
  }, root);
}

/** 外部移动后重新绑定文件身份的请求体。 */
export interface RebindRequest {
  /** 文件标识；重新绑定后保持不变，标签与采集来源随之保留。 */
  fileId: string;
  /** 新的原件相对路径；必须来自已扫描出的未纳管候选。 */
  relativePath: string;
  /** 调用者看到的文件修订号；与当前文档不一致时服务端拒绝并要求重新加载。 */
  expectedRevision: number;
  /** 显式确认重新绑定。 */
  confirm: true;
}

/**
 * 把一个缺失原件的文件重新绑定到新的原件路径。
 * 只改文件身份指向的位置，不移动也不删除任何原件；成功后返回完整的最新项目状态。
 */
export function rebindFile(projectRoot: string | null, body: RebindRequest): Promise<ProjectStateReady> {
  return send<ProjectStateReady>(
    {
      method: 'POST',
      url: `${PROJECT_PREFIX}/rebind`,
      data: body,
    },
    projectRoot,
  );
}

/** 按 JSON 事实重建索引。 */
export function rebuildIndex(projectRoot: string | null): Promise<ProjectStateReady> {
  return send<ProjectStateReady>(
    {
      method: 'POST',
      url: `${PROJECT_PREFIX}/rebuild-index`,
      // 发送空 JSON 对象，避免 axios 对无请求体的 POST 填上表单类型而被后端以 415 拒绝。
      data: {},
    },
    projectRoot,
  );
}

/** 查询请求体。 */
export interface QueryRequest {
  sortBy?: 'updatedAt' | 'modifiedAt' | 'size' | 'name' | 'path' | 'type';
  sortOrder?: 'asc' | 'desc';
  offset?: number;
  /** 条件树；null 表示浏览全部。 */
  query: unknown;
  /**
   * 目录范围；空串表示根目录（含全部后代文件），非空表示该目录及全部后代，省略表示不限制目录。
   * 由服务端附加为必须满足的条件，与条件树取交集。
   */
  space?: string;
  /** 为 true 时只返回没有任何标签的文件；false 或省略不做额外限制，与条件树、目录取交集。 */
  untagged?: boolean;
  /** 每页条数。 */
  limit?: number;
  /** 翻页锚点。 */
  anchor?: SearchAnchor;
}

/** 执行条件树检索。 */
export function queryProject(
  projectRoot: string | null,
  request: QueryRequest,
  signal?: AbortSignal,
): Promise<ProjectQueryResponse> {
  return send<ProjectQueryResponse>(
    { method: 'POST', url: `${PROJECT_PREFIX}/query`, data: request, ...(signal ? { signal } : {}) },
    projectRoot,
  );
}

/** 批量赋标请求体。 */
export interface BatchRequest {
  /** 默认追加；仅显式替换允许空集合。 */
  mode?: 'append' | 'remove' | 'replace';
  /** 清单修订号。 */
  expectedManifestRevision: number;
  /** 赋标目标。 */
  target: BatchTarget;
  /** 目标文件与各自的修订号。 */
  files: Array<{ fileId: string; expectedFileRevision: number }>;
}

/** 批量赋标，按文件区分结果。 */
export function assignBatch(
  projectRoot: string | null,
  request: BatchRequest,
): Promise<BatchAssignmentResponse> {
  return send<BatchAssignmentResponse>(
    { method: 'POST', url: `${PROJECT_PREFIX}/assign`, data: request },
    projectRoot,
  );
}

/** 单文件标签写入的公共请求体；增、删、改都直接传标签字符串数组。 */
export interface FileTagsRequest {
  /** 要写入或移除的标签名。 */
  tags: string[];
  /** 清单修订号。 */
  expectedManifestRevision: number;
  /** 文件修订号。 */
  expectedFileRevision: number;
}

/** 向单个文件追加标签。 */
export function addFileTags(
  projectRoot: string | null,
  fileId: string,
  body: FileTagsRequest,
): Promise<FileTagMutationResponse> {
  return send<FileTagMutationResponse>(
    {
      method: 'POST',
      url: `${PROJECT_PREFIX}/files/${encodeURIComponent(fileId)}/tags`,
      data: body,
    },
    projectRoot,
  );
}

/** 从单个文件移除标签。 */
export function removeFileTags(
  projectRoot: string | null,
  fileId: string,
  body: FileTagsRequest,
): Promise<FileTagMutationResponse> {
  return send<FileTagMutationResponse>(
    {
      method: 'DELETE',
      url: `${PROJECT_PREFIX}/files/${encodeURIComponent(fileId)}/tags`,
      data: body,
      headers: { 'Content-Type': 'application/json' },
    },
    projectRoot,
  );
}

/** 整体替换单个文件的标签；空数组表示清空。 */
export function replaceFileTags(
  projectRoot: string | null,
  fileId: string,
  body: FileTagsRequest,
): Promise<FileTagMutationResponse> {
  return send<FileTagMutationResponse>(
    {
      method: 'PUT',
      url: `${PROJECT_PREFIX}/files/${encodeURIComponent(fileId)}/tags`,
      data: body,
    },
    projectRoot,
  );
}

/** 文件改名请求体；`expectedRevision` 是调用者看到的文件修订号。 */
export interface RenameFileRequest {
  /** 新的文件名，只含名称不含目录。 */
  name: string;
  /** 文件修订号；与当前不一致时服务端拒绝并要求重新加载。 */
  expectedRevision: number;
}

/** 文件删除响应；永久删除返回文件标识与确认标记，不返回已删除的文件视图。 */
export interface DeleteFileResponse {
  /** 最新清单。 */
  manifest: ProjectManifest;
  /** 写文件不修改预设。 */
  manifestChanged: false;
  /** 被删除的文件标识。 */
  fileId: string;
  /** 固定为 true，表示原件与元数据已删除。 */
  deleted: true;
  /** 索引是否可用。 */
  indexReady: boolean;
  /** 索引代次。 */
  indexGeneration: number | null;
}

/** 直接发送文件字节，目标信息编码在媒体类型参数里，避免进入请求地址。 */
export function uploadFile(root: string | null, directory: string, file: File): Promise<FileTagMutationResponse> {
  const target = encodeURIComponent(JSON.stringify({ directory, name: file.name }));
  return send({
    method: 'POST', url: `${PROJECT_PREFIX}/upload`, timeout: NO_TIMEOUT,
    headers: { 'Content-Type': `application/octet-stream; target=${target}` }, data: file,
  }, root);
}

/** 按项目内文件身份移动，不传递原件绝对路径。 */
export function moveFile(root: string | null, directory: string, file: PublicFile): Promise<FileTagMutationResponse> {
  return send({
    method: 'POST', url: `${PROJECT_PREFIX}/files/${encodeURIComponent(file.fileId)}/move`,
    timeout: NO_TIMEOUT, data: { directory, expectedRevision: file.revision },
  }, root);
}

/** 重命名文件原件，保留文件标识、标签与采集来源。 */
export function renameFile(
  projectRoot: string | null,
  fileId: string,
  body: RenameFileRequest,
): Promise<FileTagMutationResponse> {
  return send<FileTagMutationResponse>(
    {
      method: 'PATCH',
      url: `${PROJECT_PREFIX}/files/${encodeURIComponent(fileId)}/name`,
      data: body,
    },
    projectRoot,
  );
}

/** 永久删除文件原件与元数据。 */
export function deleteFile(
  projectRoot: string | null,
  fileId: string,
  body: { expectedRevision: number },
): Promise<DeleteFileResponse> {
  return send<DeleteFileResponse>(
    {
      method: 'DELETE',
      url: `${PROJECT_PREFIX}/files/${encodeURIComponent(fileId)}`,
      data: body,
      headers: { 'Content-Type': 'application/json' },
    },
    projectRoot,
  );
}

/** 标签重排请求体；`tags` 必须是文件当前标签的一个排列。 */
export interface ReorderTagsRequest {
  /** 完整的新标签顺序。 */
  tags: string[];
  /** 文件修订号；与当前不一致时服务端拒绝并要求重新加载。 */
  expectedRevision: number;
}

/** 按给定顺序保存文件标签顺序。 */
export function reorderFileTags(
  projectRoot: string | null,
  fileId: string,
  body: ReorderTagsRequest,
): Promise<FileTagMutationResponse> {
  return send<FileTagMutationResponse>(
    {
      method: 'PATCH',
      url: `${PROJECT_PREFIX}/files/${encodeURIComponent(fileId)}/tag-order`,
      data: body,
    },
    projectRoot,
  );
}

/** 读取受限纯文本预览。 */
export function fetchPreview(projectRoot: string | null, fileId: string): Promise<TextPreview> {
  return send<TextPreview>(
    {
      method: 'GET',
      url: `${PROJECT_PREFIX}/files/${encodeURIComponent(fileId)}/preview`,
      params: { maxBytes: PREVIEW_MAX_BYTES },
    },
    projectRoot,
  );
}

/** 用系统默认程序打开项目内的原件；响应只确认已交给系统，不含绝对路径。 */
export function openFileWithSystem(
  projectRoot: string | null,
  fileId: string,
): Promise<{ opened: boolean }> {
  return send<{ opened: boolean }>(
    {
      method: 'POST',
      url: `${PROJECT_PREFIX}/files/${encodeURIComponent(fileId)}/open`,
      // 发送空 JSON 对象，避免 axios 对无请求体的 POST 填上表单类型而被后端拒绝。
      data: {},
    },
    projectRoot,
  );
}

/** 允许预览的图片类型；其它类型一律不展示。 */
export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'image/x-icon',
] as const;

/** 允许的图片类型集合。 */
const ALLOWED_IMAGE_MIME_SET: ReadonlySet<string> = new Set(ALLOWED_IMAGE_MIME_TYPES);

/** 判断响应类型是否是允许预览的图片。 */
export function isAllowedImageMimeType(mimeType: unknown): boolean {
  return typeof mimeType === 'string' && ALLOWED_IMAGE_MIME_SET.has(mimeType);
}

/** 图片预览请求被取消时抛出的错误。 */
export class PreviewCancelledError extends Error {
  constructor() {
    super(t('api.previewCancelled'));
    this.name = 'PreviewCancelledError';
  }
}

/** 受限图片预览结果：二进制内容与它的类型。 */
export interface ImagePreview {
  /** 图片二进制。 */
  blob: Blob;
  /** 服务端声明的类型。 */
  mimeType: string;
}

/**
 * 读取受限图片预览。
 *
 * 项目标识与可选项目根只放在请求头里，绝不拼进 URL；响应按二进制读取（`responseType: 'blob'`），
 * 拿到后核对类型，只接受 PNG、JPEG、GIF 与 WebP，其它类型直接拒绝，不交给界面渲染。
 * `signal` 用于取消：切换文件或离开时调用方会中止旧请求。
 */
export async function fetchImagePreview(
  projectRoot: string | null,
  fileId: string,
  signal?: AbortSignal,
): Promise<ImagePreview> {
  try {
    const response = await requestApi<Blob>({
      method: 'GET',
      url: `${PROJECT_PREFIX}/files/${encodeURIComponent(fileId)}/image`,
      responseType: 'blob',
      ...(signal === undefined ? {} : { signal }),
      ...withProjectClient({}, projectRoot),
    });
    const blob = response.data;
    const mimeType = typeof blob?.type === 'string' ? blob.type : '';
    if (!isAllowedImageMimeType(mimeType)) {
      throw new ProjectRequestError(
        HTTP_UNSUPPORTED_MEDIA_TYPE,
        mimeType === ''
          ? t('api.imageUnsupported')
          : t('api.imageUnsupportedWithMime', { mimeType }),
      );
    }
    return { blob, mimeType };
  } catch (error) {
    if (axios.isCancel(error)) {
      throw new PreviewCancelledError();
    }
    throw await toProjectError(error);
  }
}

/** 当前格式和项目中的全部版本。存在不兼容分片时不发放读写代次。 */
export interface ImageInventory {
  version: number;
  versions: number[];
  epoch: string | null;
  exists: boolean;
  parts: string[];
  bytes: number;
}

/** 明确清理时由服务端更换代次，拒绝其他页面的迟到写入。 */
export async function imageInventory(root: string | null, projectId: string, clear = false, signal?: AbortSignal) {
  const response = await requestApi<ImageInventory>(withProjectClient({
    method: clear ? 'DELETE' : 'GET',
    url: `${PROJECT_PREFIX}/image-index/${encodeURIComponent(projectId)}`,
    signal,
  }, root));
  return response.data;
}

/** 分片直接使用二进制传输，避免编码膨胀。 */
export async function imagePart(root: string | null, epoch: string, part: string, signal: AbortSignal, data?: ArrayBuffer) {
  const response = await requestApi<ArrayBuffer>(withProjectClient({
    method: data ? 'PUT' : 'GET',
    url: `${PROJECT_PREFIX}/image-index/${encodeURIComponent(epoch)}/${encodeURIComponent(part)}`,
    responseType: 'arraybuffer',
    headers: data ? { 'Content-Type': 'application/octet-stream' } : {},
    data,
    signal,
  }, root));
  return response.data;
}
