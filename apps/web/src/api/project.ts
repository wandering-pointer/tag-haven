/**
 * 项目接口的请求与响应类型，以及按次带密钥的请求函数。
 *
 * 类型与 `apps/server/src/services/project.ts` 的对外响应保持一致；前端只做展示，
 * 不复制服务端的校验、排序与分页规则。所有请求都经 `requestApi` 解析基址，
 * 密钥只通过 `withProjectToken` 附加在这一次请求上，不设置任何全局凭据。
 */
import axios, { type AxiosRequestConfig } from 'axios';
import { ApiNotReadyError, requestApi, withProjectToken } from './client';

/** 项目接口在 API 基址下的路径前缀。 */
const PROJECT_PREFIX = '/project';

/** 预览读取的字节上限；与服务端默认值一致。 */
export const PREVIEW_MAX_BYTES = 262_144;

/** 后端表示不支持该媒体类型的状态码。 */
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;

/** 标签。 */
export interface ProjectTag {
  /** 标签标识。 */
  id: string;
  /** 显示名。 */
  name: string;
  /** 是否已停用。 */
  retired: boolean;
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
  /** 全部标签，含已停用。 */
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

/** 对前端暴露的逐文件视图；`tagIds` 只含在用标签。 */
export interface PublicFile {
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
  /** 在用标签标识。 */
  tagIds: string[];
  /** 原件观察值。 */
  observation?: FileObservation;
  /** 采集来源。 */
  source?: FileSource;
  /** 原件当前是否在线。 */
  present: boolean;
}

/** 空间条目。 */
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
  /** 空间列表。 */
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
  /** 清单是否被改动（例如按名称新建了标签）。 */
  manifestChanged: boolean;
  /** 最新文件视图。 */
  file: PublicFile;
  /** 文件是否变化。 */
  changed: boolean;
  /** 按名称赋标时返回涉及的在用标签。 */
  tags?: ProjectTag[];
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
  /** 清单是否被改动。 */
  manifestChanged: boolean;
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
  /** 在用标签标识。 */
  tagIds: string[];
  /** 标签显示名。 */
  tags: Array<{ id: string; name: string }>;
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
  | { kind: 'tags'; tagIds: string[] }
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
      return new ProjectRequestError(0, '无法连接本机后端服务');
    }
    const body = await readErrorBody(response.data);
    const message =
      typeof body.message === 'string' && body.message !== ''
        ? body.message
        : `请求失败（${response.status}）`;
    return new ProjectRequestError(response.status, message);
  }
  return new ProjectRequestError(0, error instanceof Error ? error.message : String(error));
}

/** 发一次带密钥的项目请求；失败时抛出 `ProjectRequestError` 或 `ApiNotReadyError`。 */
async function send<T>(config: AxiosRequestConfig, token: string): Promise<T> {
  try {
    const { data } = await requestApi<T>(withProjectToken(config, token));
    return data;
  } catch (error) {
    throw await toProjectError(error);
  }
}

/** 读取项目状态。 */
export function fetchProjectState(token: string): Promise<ProjectState> {
  return send<ProjectState>({ method: 'GET', url: `${PROJECT_PREFIX}/state` }, token);
}

/** 显式初始化空项目。 */
export function initializeProject(token: string, name: string): Promise<ProjectState> {
  return send<ProjectState>(
    { method: 'POST', url: `${PROJECT_PREFIX}/initialize`, data: { name } },
    token,
  );
}

/** 重新扫描原件并同步索引。 */
export function refreshProject(token: string): Promise<ProjectState> {
  return send<ProjectState>({ method: 'POST', url: `${PROJECT_PREFIX}/refresh` }, token);
}

/** 列出未纳管原件与缺失文件。 */
export function fetchCandidates(token: string): Promise<CandidatesResponse> {
  return send<CandidatesResponse>({ method: 'GET', url: `${PROJECT_PREFIX}/candidates` }, token);
}

/** 显式确认纳管一个原件。 */
export function adoptFile(token: string, relativePath: string): Promise<AdoptResponse> {
  return send<AdoptResponse>(
    {
      method: 'POST',
      url: `${PROJECT_PREFIX}/adopt`,
      data: { relativePath, confirm: true },
    },
    token,
  );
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
export function rebindFile(token: string, body: RebindRequest): Promise<ProjectStateReady> {
  return send<ProjectStateReady>(
    {
      method: 'POST',
      url: `${PROJECT_PREFIX}/rebind`,
      data: body,
    },
    token,
  );
}

/** 按 JSON 事实重建索引。 */
export function rebuildIndex(token: string): Promise<ProjectStateReady> {
  return send<ProjectStateReady>(
    { method: 'POST', url: `${PROJECT_PREFIX}/rebuild-index` },
    token,
  );
}

/** 查询请求体。 */
export interface QueryRequest {
  /** 条件树；null 表示浏览全部。 */
  query: unknown;
  /** 空间范围；由服务端附加为必须满足的条件。 */
  space?: string;
  /** 每页条数。 */
  limit?: number;
  /** 翻页锚点。 */
  anchor?: SearchAnchor;
}

/** 执行条件树检索。 */
export function queryProject(token: string, request: QueryRequest): Promise<ProjectQueryResponse> {
  return send<ProjectQueryResponse>(
    { method: 'POST', url: `${PROJECT_PREFIX}/query`, data: request },
    token,
  );
}

/** 批量赋标请求体。 */
export interface BatchRequest {
  /** 清单修订号。 */
  expectedManifestRevision: number;
  /** 赋标目标。 */
  target: BatchTarget;
  /** 目标文件与各自的修订号。 */
  files: Array<{ fileId: string; expectedFileRevision: number }>;
}

/** 批量赋标，按文件区分结果。 */
export function assignBatch(token: string, request: BatchRequest): Promise<BatchAssignmentResponse> {
  return send<BatchAssignmentResponse>(
    { method: 'POST', url: `${PROJECT_PREFIX}/assign`, data: request },
    token,
  );
}

/** 从文件移除标签。 */
export function removeFileTags(
  token: string,
  fileId: string,
  body: { tagIds: string[]; expectedManifestRevision: number; expectedFileRevision: number },
): Promise<FileTagMutationResponse> {
  return send<FileTagMutationResponse>(
    {
      method: 'DELETE',
      url: `${PROJECT_PREFIX}/files/${encodeURIComponent(fileId)}/tags`,
      data: body,
      headers: { 'Content-Type': 'application/json' },
    },
    token,
  );
}

/** 读取受限纯文本预览。 */
export function fetchPreview(token: string, fileId: string): Promise<TextPreview> {
  return send<TextPreview>(
    {
      method: 'GET',
      url: `${PROJECT_PREFIX}/files/${encodeURIComponent(fileId)}/preview`,
      params: { maxBytes: PREVIEW_MAX_BYTES },
    },
    token,
  );
}

/** 允许预览的图片类型；其它类型一律不展示。 */
export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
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
    super('预览请求已取消');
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
 * 密钥只放在请求头里，绝不拼进 URL；响应按二进制读取（`responseType: 'blob'`），
 * 拿到后核对类型，只接受 PNG、JPEG、GIF 与 WebP，其它类型直接拒绝，不交给界面渲染。
 * `signal` 用于取消：切换文件或离开时调用方会中止旧请求。
 */
export async function fetchImagePreview(
  token: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<ImagePreview> {
  try {
    const response = await requestApi<Blob>({
      method: 'GET',
      url: `${PROJECT_PREFIX}/files/${encodeURIComponent(fileId)}/image`,
      responseType: 'blob',
      ...(signal === undefined ? {} : { signal }),
      ...withProjectToken({}, token),
    });
    const blob = response.data;
    const mimeType = typeof blob?.type === 'string' ? blob.type : '';
    if (!isAllowedImageMimeType(mimeType)) {
      throw new ProjectRequestError(
        HTTP_UNSUPPORTED_MEDIA_TYPE,
        `不支持预览这种图片类型${mimeType === '' ? '' : `：${mimeType}`}`,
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
