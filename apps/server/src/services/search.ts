/**
 * 内存条件树检索执行器。
 *
 * 在调用方提供的项目快照上完成查询树求值、项目隔离、排序与锚点分页；不访问数据库或文件系统，
 * 也不修改输入对象。语义依据见 docs/设计/索引与检索.md：项目范围由会话强制附加，
 * 查询树先经共享层校验；否定条件对项目可查询文件全集求补集。
 */

import { normalizeQueryText, serializeQuery, validateQuery } from '@tag-haven/shared';
import type { QueryNode } from '@tag-haven/shared';
import { getParentDirectory, normalizeName } from '../lib/metadata.js';

/** 分页默认返回条数。 */
export const DEFAULT_SEARCH_LIMIT = 50;

/** 分页允许的最大返回条数。 */
export const MAX_SEARCH_LIMIT = 200;

/** 请求参数或查询条件错误对应的 HTTP 状态码。 */
const STATUS_BAD_REQUEST = 400;

/** 翻页锚点失效对应的 HTTP 状态码；客户端应回到第一页重新查询。 */
const STATUS_CONFLICT = 409;

/** 服务端数据不变量被破坏对应的 HTTP 状态码；对外不暴露内部细节。 */
const STATUS_INTERNAL_SERVER_ERROR = 500;

/** 根目录的比较键：根层文件没有父目录。 */
const ROOT_DIRECTORY_KEY = '';

/** 目录路径分隔符。 */
const PATH_SEPARATOR = '/';

/** 检索领域错误码；接入层按错误码或状态码转换为响应。 */
export type SearchErrorCode =
  | 'PROJECT_MISMATCH'
  | 'INVALID_QUERY'
  | 'INVALID_LIMIT'
  | 'INVALID_SORT'
  | 'INVALID_OFFSET'
  | 'INVALID_ANCHOR'
  | 'ANCHOR_MISMATCH'
  | 'INVALID_SNAPSHOT';

/** 可选的排序字段：名称、大小、修改时间、业务更新时间、完整路径与扩展名类型。 */
export type SearchSortBy = 'name' | 'size' | 'modifiedAt' | 'updatedAt' | 'path' | 'type';

/** 排序方向；缺省降序。 */
export type SearchSortOrder = 'asc' | 'desc';

/** 全部允许的排序字段。 */
const SEARCH_SORT_BY_VALUES: readonly SearchSortBy[] = [
  'name',
  'size',
  'modifiedAt',
  'updatedAt',
  'path',
  'type',
];

/** 全部允许的排序方向。 */
const SEARCH_SORT_ORDER_VALUES: readonly SearchSortOrder[] = ['asc', 'desc'];

/** 默认排序字段：原件修改时间倒序。 */
const DEFAULT_SORT_BY: SearchSortBy = 'modifiedAt';

/** 默认排序方向。 */
const DEFAULT_SORT_ORDER: SearchSortOrder = 'desc';

/** 旧式翻页锚点省略排序字段时按业务更新时间降序解释。 */
const LEGACY_ANCHOR_SORT_BY: SearchSortBy = 'updatedAt';

/** 非负十进制整数字符串写法，用于大小锚点值校验。 */
const NON_NEGATIVE_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]*)$/;

/** 检索领域错误，携带错误码与建议的 HTTP 状态码。 */
export class SearchError extends Error {
  /** 机器可读的错误类别。 */
  readonly code: SearchErrorCode;

  /** 建议的 HTTP 状态码。 */
  readonly statusCode: number;

  constructor(code: SearchErrorCode, message: string, statusCode: number) {
    super(message);
    this.name = 'SearchError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/** 检索用的项目内标签记录；只包含检索需要的字段。 */
export interface SearchTagRecord {
  /** 标签所属的项目标识。 */
  readonly projectId: string;
  /** 标签标识。 */
  readonly id: string;
  /** 标签显示名；解析时按名称规则裁剪空白并规范化。 */
  readonly name: string;
}

/** 检索用的项目内文件记录；原件状态与身份冲突是调用方给出的派生值。 */
export interface SearchFileRecord {
  /** 文件所属的项目标识。 */
  readonly projectId: string;
  /** 文件标识，在同一项目内唯一。 */
  readonly fileId: string;
  /** 相对文件根的完整路径，使用 `/` 分段。 */
  readonly relativePath: string;
  /** 文件当前引用的标签标识；不存在或跨项目的引用不会参与匹配。 */
  readonly tagIds: readonly string[];
  /** 业务更新时间，ISO 8601 UTC 字符串；检索按它排序，不使用索引重建时间。 */
  readonly updatedAt: string;
  /** 网页采集来源标题，可选；参与关键词匹配。 */
  readonly sourceTitle?: string;
  /** 原件大小（十进制整数字符串）；未知时不出现或为 null。 */
  readonly sizeBytes?: string | null;
  /** 原件修改时间（ISO 8601 UTC）；未知时不出现或为 null。 */
  readonly modifiedAt?: string | null;
  /** 原件当前是否在线；离线文件仍可检索，但标记为不可预览。 */
  readonly present: boolean;
  /** 是否为身份冲突记录；冲突记录不混入结果，缺省为 false。 */
  readonly identityConflict?: boolean;
}

/** 一次检索使用的项目快照；所有记录都显式携带项目标识，执行器再次按项目隔离。 */
export interface SearchSnapshot {
  /** 快照所属的项目标识，必须与请求项目一致。 */
  readonly projectId: string;
  /** 当前关系投影的索引代次，与翻页锚点绑定；必须是非负整数。 */
  readonly indexGeneration: number;
  /** 本次投影可见的标签记录（可包含其他项目，由执行器过滤）。 */
  readonly tags: readonly SearchTagRecord[];
  /** 本次投影可见的文件记录（可包含其他项目，由执行器过滤）。 */
  readonly files: readonly SearchFileRecord[];
}

/**
 * 翻页锚点：绑定项目、查询条件、作用域、索引代次与排序方式，位置取上一页最后一项的排序字段值与文件标识。
 * 旧式锚点省略 sortBy、sortOrder 与 sortValue 时按业务更新时间降序解释。
 */
export interface SearchAnchor {
  /** 锚点所属的项目标识。 */
  readonly projectId: string;
  /** 锚点对应的查询条件指纹，由序列化后的条件树表示。 */
  readonly queryFingerprint: string;
  /** 锚点生成时的索引代次。 */
  readonly indexGeneration: number;
  /** 上一页最后一项的业务更新时间。 */
  readonly updatedAt: string;
  /** 上一页最后一项的文件标识。 */
  readonly fileId: string;
  /** 生成锚点时的排序字段；省略时按 updatedAt 解释。 */
  readonly sortBy?: SearchSortBy;
  /** 生成锚点时的排序方向；省略时按 desc 解释。 */
  readonly sortOrder?: SearchSortOrder;
  /** 上一页最后一项的排序字段值；大小与时间为字符串或 null，名称、路径与类型为字符串。 */
  readonly sortValue?: string | null;
}

/** 规范化后的锚点：省略字段补齐默认排序，旧式锚点以业务更新时间作为排序值。 */
interface ParsedAnchor {
  projectId: string;
  queryFingerprint: string;
  indexGeneration: number;
  updatedAt: string;
  fileId: string;
  sortBy: SearchSortBy;
  sortOrder: SearchSortOrder;
  sortValue: string | null;
}

/** 检索请求；项目标识由会话强制传入，查询条件重新校验后才执行。 */
export interface SearchRequest {
  /** 当前会话的项目标识；与快照项目不一致时拒绝请求。 */
  readonly projectId: string;
  /** 待校验的条件树；null 表示空查询，浏览项目内全部可查询文件。 */
  readonly query: unknown;
  /** 分页条数，缺省为 DEFAULT_SEARCH_LIMIT。 */
  readonly limit?: number;
  /** 上一页返回的锚点；缺省时从第一项开始。 */
  readonly anchor?: SearchAnchor;
  /** 任意跳页的起始偏移量（从 0 开始）；与 anchor 互斥。 */
  readonly offset?: number;
  /** 排序字段，缺省按原件修改时间。 */
  readonly sortBy?: SearchSortBy;
  /** 排序方向，缺省降序。 */
  readonly sortOrder?: SearchSortOrder;
  /**
   * 目录范围：只返回位于该目录自身及全部后代目录中的文件；空串、`/` 或省略表示根目录，
   * 根目录包含项目内全部目录与文件。该值纳入查询指纹，避免跨目录范围复用锚点。
   */
  readonly space?: string;
  /**
   * 无标签筛选：true 时只保留未引用任何在用标签的文件；false 或省略不做额外限制。
   * 与查询条件、目录范围及分页取交集；该值纳入查询指纹，避免开启前后复用锚点。
   */
  readonly untagged?: boolean;
  /**
   * 把目录路径转换为目录比较键，需与快照数据遵循同一绑定卷规则；
   * 缺省使用 normalizeQueryText（NFKC 后不依赖地区的小写）。转换结果必须保留 `/` 作为路径段分隔符，
   * 执行器以「等于该键或以 `该键/` 开头」判断后代目录。
   */
  readonly toDirectoryKey?: (directory: string) => string;
}

/** 检索结果中的单个文件。 */
export interface SearchResultItem {
  /** 文件标识。 */
  readonly fileId: string;
  /** 相对文件根的完整路径。 */
  readonly relativePath: string;
  /** 业务更新时间。 */
  readonly updatedAt: string;
  /** 本项目在用标签标识，按文件原引用顺序去重。 */
  readonly tagIds: readonly string[];
  /** 原件是否可预览；缺失原件但元数据完好的文件为 false。 */
  readonly previewable: boolean;
}

/** 一页检索结果。 */
export interface SearchPage {
  /** 本次请求的项目标识。 */
  readonly projectId: string;
  /** 本次使用的索引代次。 */
  readonly indexGeneration: number;
  /** 本次查询条件指纹，与锚点绑定的值一致。 */
  readonly queryFingerprint: string;
  /** 当前页的文件，已按请求的排序字段与方向排列，平局按文件标识升序。 */
  readonly items: readonly SearchResultItem[];
  /** 满足条件的文件总数（不受当前页与锚点截断影响）。 */
  readonly total: number;
  /** 本次实际使用的分页条数。 */
  readonly limit: number;
  /** 下一页锚点；没有更多结果时为 null。 */
  readonly nextAnchor: SearchAnchor | null;
}

/** 预处理后的可检索文件；比较键在单次检索开始时计算一次。 */
interface PreparedFile {
  /** 文件标识。 */
  readonly fileId: string;
  /** 相对文件根的完整路径。 */
  readonly relativePath: string;
  /** 相对路径按文本规范化得到的键，用于路径排序。 */
  readonly relativePathKey: string;
  /** 文件名（相对路径最后一段）。 */
  readonly fileName: string;
  /** 文件名按文本规范化得到的键，用于名称排序。 */
  readonly fileNameKey: string;
  /** 扩展名类型比较键（不含点、小写）；没有扩展名时为空串，用于类型排序。 */
  readonly typeKey: string;
  /** 业务更新时间。 */
  readonly updatedAt: string;
  /** 业务更新时间对应的毫秒数，用于排序与锚点比较。 */
  readonly updatedAtMs: number;
  /** 原件修改时间原始写法；未知时为 null。 */
  readonly modifiedAt: string | null;
  /** 原件修改时间对应的毫秒数；未知时为 null。 */
  readonly modifiedAtMs: number | null;
  /** 原件大小原始十进制字符串；未知时为 null。 */
  readonly sizeText: string | null;
  /** 原件大小数值；未知时为 null。 */
  readonly sizeBytes: bigint | null;
  /** 本项目在用标签标识（去重）。 */
  readonly tagIds: readonly string[];
  /** 原件是否可预览。 */
  readonly previewable: boolean;
  /** 父目录按绑定卷规则得到的比较键，用于空间与目录条件。 */
  readonly directoryKey: string;
  /** 父目录按文本规范化得到的键，用于关键词匹配。 */
  readonly directoryTextKey: string;
  /** 文件名按文本规范化得到的键，用于关键词匹配。 */
  readonly filenameKey: string;
  /** 网页标题按文本规范化得到的键；没有来源时为 undefined。 */
  readonly titleKey: string | undefined;
}

/** 单次检索使用的只读上下文与索引。 */
interface SearchContext {
  /** 已按项目、身份与去重规则筛选并预处理的文件。 */
  readonly files: readonly PreparedFile[];
  /** 项目可查询文件全集，否定条件相对它求补集。 */
  readonly allFileIds: ReadonlySet<string>;
  /** 在用标签的名称比较键到标签标识集合。 */
  readonly tagIdsByName: ReadonlyMap<string, ReadonlySet<string>>;
  /** 在用标签标识到引用它的文件标识集合。 */
  readonly fileIdsByTagId: ReadonlyMap<string, ReadonlySet<string>>;
  /** 目录比较键转换函数。 */
  readonly toDirectoryKey: (directory: string) => string;
}

/** 判断值是否为非数组的普通对象，用于校验外部传入的锚点与快照。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 生成快照数据错误；快照字段类型或取值不合法时拒绝执行，不静默跳过。 */
function invalidSnapshot(message: string): SearchError {
  return new SearchError(
    'INVALID_SNAPSHOT',
    `检索快照无效：${message}`,
    STATUS_INTERNAL_SERVER_ERROR,
  );
}

/** 生成翻页锚点失效错误；客户端应丢弃旧分页结果并从第一页重新查询。 */
function anchorMismatch(message: string): SearchError {
  return new SearchError('ANCHOR_MISMATCH', message, STATUS_CONFLICT);
}

/** 校验并返回分页条数：缺省取默认值，非整数或越界时抛出 INVALID_LIMIT。 */
function resolveLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return DEFAULT_SEARCH_LIMIT;
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
    throw new SearchError(
      'INVALID_LIMIT',
      `分页条数必须为 1 到 ${MAX_SEARCH_LIMIT} 的整数`,
      STATUS_BAD_REQUEST,
    );
  }
  return limit;
}

/** 生成翻页锚点格式错误。 */
function invalidAnchor(): SearchError {
  return new SearchError('INVALID_ANCHOR', '翻页锚点格式无效，请从第一页重新查询', STATUS_BAD_REQUEST);
}

/** 判断值是否为允许的排序字段。 */
function isSortBy(value: unknown): value is SearchSortBy {
  return typeof value === 'string' && (SEARCH_SORT_BY_VALUES as readonly string[]).includes(value);
}

/** 判断值是否为允许的排序方向。 */
function isSortOrder(value: unknown): value is SearchSortOrder {
  return typeof value === 'string' && (SEARCH_SORT_ORDER_VALUES as readonly string[]).includes(value);
}

/** 校验并返回排序字段；缺省为原件修改时间。 */
function resolveSortBy(value: unknown): SearchSortBy {
  if (value === undefined) {
    return DEFAULT_SORT_BY;
  }
  if (!isSortBy(value)) {
    throw new SearchError('INVALID_SORT', '排序字段无效', STATUS_BAD_REQUEST);
  }
  return value;
}

/** 校验并返回排序方向；缺省为降序。 */
function resolveSortOrder(value: unknown): SearchSortOrder {
  if (value === undefined) {
    return DEFAULT_SORT_ORDER;
  }
  if (!isSortOrder(value)) {
    throw new SearchError('INVALID_SORT', '排序方向必须为 asc 或 desc', STATUS_BAD_REQUEST);
  }
  return value;
}

/** 校验任意跳页偏移量：必须为非负安全整数；缺省返回 undefined。 */
function resolveOffset(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new SearchError('INVALID_OFFSET', '偏移量必须为非负整数', STATUS_BAD_REQUEST);
  }
  return value;
}

/** 校验目录范围：只接受字符串，去掉首尾斜杠；空串表示根目录。 */
function resolveSpaceScope(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new SearchError('INVALID_QUERY', '目录参数必须为字符串', STATUS_BAD_REQUEST);
  }
  return trimDirectorySlashes(value);
}

/** 校验无标签筛选：只接受布尔值；省略或 false 表示不限制。 */
function resolveUntagged(value: unknown): boolean {
  if (value === undefined) {
    return false;
  }
  if (typeof value !== 'boolean') {
    throw new SearchError('INVALID_QUERY', '无标签筛选必须为布尔值', STATUS_BAD_REQUEST);
  }
  return value;
}

/** 校验外部传入的翻页锚点形状；字段缺失、类型不符或排序值非法时抛出 INVALID_ANCHOR。 */
function parseAnchor(value: unknown): ParsedAnchor {
  if (!isRecord(value)) {
    throw invalidAnchor();
  }
  const { projectId, queryFingerprint, indexGeneration, updatedAt, fileId } = value;
  if (
    typeof projectId !== 'string' ||
    projectId === '' ||
    typeof queryFingerprint !== 'string' ||
    typeof indexGeneration !== 'number' ||
    !Number.isSafeInteger(indexGeneration) ||
    typeof updatedAt !== 'string' ||
    Number.isNaN(Date.parse(updatedAt)) ||
    typeof fileId !== 'string' ||
    fileId === ''
  ) {
    throw invalidAnchor();
  }

  let sortBy: SearchSortBy;
  if (value.sortBy === undefined) {
    // 旧式锚点未携带排序字段，按当时的默认业务更新时间降序解释。
    sortBy = LEGACY_ANCHOR_SORT_BY;
  } else if (isSortBy(value.sortBy)) {
    sortBy = value.sortBy;
  } else {
    throw invalidAnchor();
  }
  let sortOrder: SearchSortOrder;
  if (value.sortOrder === undefined) {
    sortOrder = DEFAULT_SORT_ORDER;
  } else if (isSortOrder(value.sortOrder)) {
    sortOrder = value.sortOrder;
  } else {
    throw invalidAnchor();
  }

  let sortValue: string | null;
  if (value.sortValue === undefined) {
    if (sortBy !== 'updatedAt') {
      throw invalidAnchor();
    }
    sortValue = updatedAt;
  } else if (value.sortValue === null) {
    if (sortBy !== 'size' && sortBy !== 'modifiedAt') {
      throw invalidAnchor();
    }
    sortValue = null;
  } else if (typeof value.sortValue === 'string') {
    if (sortBy === 'size' && !NON_NEGATIVE_DECIMAL_PATTERN.test(value.sortValue)) {
      throw invalidAnchor();
    }
    if (
      (sortBy === 'updatedAt' || sortBy === 'modifiedAt') &&
      Number.isNaN(Date.parse(value.sortValue))
    ) {
      throw invalidAnchor();
    }
    sortValue = value.sortValue;
  } else {
    throw invalidAnchor();
  }
  return { projectId, queryFingerprint, indexGeneration, updatedAt, fileId, sortBy, sortOrder, sortValue };
}

/** 校验快照顶层：索引代次必须是非负整数，记录必须是数组。 */
function assertSnapshotShape(snapshot: SearchSnapshot): void {
  if (typeof snapshot.projectId !== 'string' || snapshot.projectId === '') {
    throw invalidSnapshot('项目标识无效');
  }
  if (!Number.isSafeInteger(snapshot.indexGeneration) || snapshot.indexGeneration < 0) {
    throw invalidSnapshot('索引代次必须是非负整数');
  }
  if (!Array.isArray(snapshot.tags) || !Array.isArray(snapshot.files)) {
    throw invalidSnapshot('标签与文件记录必须是数组');
  }
}

/** 收集本项目标签：按名称比较键索引标识，同时给出已知标签标识集合。 */
function collectActiveTags(
  snapshot: SearchSnapshot,
  projectId: string,
): { tagIdsByName: Map<string, Set<string>>; activeTagIds: Set<string> } {
  const tagIdsByName = new Map<string, Set<string>>();
  const activeTagIds = new Set<string>();
  for (const tag of snapshot.tags) {
    if (!isRecord(tag)) {
      throw invalidSnapshot('标签记录必须是对象');
    }
    if (tag.projectId !== projectId) {
      continue;
    }
    if (typeof tag.id !== 'string' || tag.id === '' || typeof tag.name !== 'string') {
      throw invalidSnapshot('标签记录的标识或名称无效');
    }
    activeTagIds.add(tag.id);
    const nameKey = normalizeName(tag.name.trim());
    const ids = tagIdsByName.get(nameKey);
    if (ids === undefined) {
      tagIdsByName.set(nameKey, new Set([tag.id]));
    } else {
      ids.add(tag.id);
    }
  }
  return { tagIdsByName, activeTagIds };
}

/** 取文件名扩展名（不含点、小写）；没有扩展名或点开头/结尾时返回空串。 */
function extractTypeKey(fileName: string): string {
  const dotIndex = fileName.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === fileName.length - 1) {
    return '';
  }
  return fileName.slice(dotIndex + 1).toLowerCase();
}

/** 读取可选大小字段：缺省或 null 返回 null；非规范十进制整数字符串视为快照错误。 */
function readOptionalSize(value: unknown, fileId: string): { text: string; bytes: bigint } | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string' || !NON_NEGATIVE_DECIMAL_PATTERN.test(value)) {
    throw invalidSnapshot(`文件 ${fileId} 的大小必须为非负十进制整数字符串`);
  }
  return { text: value, bytes: BigInt(value) };
}

/** 读取可选修改时间字段：缺省或 null 返回 null；无合法时间值视为快照错误。 */
function readOptionalModifiedAt(
  value: unknown,
  fileId: string,
): { text: string; ms: number } | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw invalidSnapshot(`文件 ${fileId} 的修改时间必须为字符串`);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw invalidSnapshot(`文件 ${fileId} 的修改时间无效`);
  }
  return { text: value, ms };
}

/**
 * 筛选并预处理项目可查询文件：排除其他项目与身份冲突记录，同一文件标识只保留首次出现；
 * 离线但元数据完好的文件保留并标记不可预览。
 */
function prepareFiles(
  snapshot: SearchSnapshot,
  projectId: string,
  activeTagIds: ReadonlySet<string>,
  toDirectoryKey: (directory: string) => string,
): PreparedFile[] {
  const seenFileIds = new Set<string>();
  const prepared: PreparedFile[] = [];
  for (const record of snapshot.files) {
    if (!isRecord(record)) {
      throw invalidSnapshot('文件记录必须是对象');
    }
    if (record.projectId !== projectId || record.identityConflict === true) {
      continue;
    }
    if (typeof record.fileId !== 'string' || record.fileId === '') {
      throw invalidSnapshot('文件标识无效');
    }
    if (seenFileIds.has(record.fileId)) {
      continue;
    }
    if (typeof record.relativePath !== 'string' || typeof record.present !== 'boolean') {
      throw invalidSnapshot(`文件 ${record.fileId} 的路径或原件状态无效`);
    }
    if (!Array.isArray(record.tagIds) || record.tagIds.some((tagId) => typeof tagId !== 'string')) {
      throw invalidSnapshot(`文件 ${record.fileId} 的标签引用必须是字符串数组`);
    }
    if (record.sourceTitle !== undefined && typeof record.sourceTitle !== 'string') {
      throw invalidSnapshot(`文件 ${record.fileId} 的来源标题必须是字符串`);
    }
    const size = readOptionalSize(record.sizeBytes, record.fileId);
    const modifiedAt = readOptionalModifiedAt(record.modifiedAt, record.fileId);
    if (record.identityConflict !== undefined && typeof record.identityConflict !== 'boolean') {
      throw invalidSnapshot(`文件 ${record.fileId} 的身份冲突标志必须是布尔值`);
    }
    if (typeof record.updatedAt !== 'string' || record.updatedAt === '') {
      throw invalidSnapshot(`文件 ${record.fileId} 的更新时间无效`);
    }
    const updatedAtMs = Date.parse(record.updatedAt);
    if (Number.isNaN(updatedAtMs)) {
      throw invalidSnapshot(`文件 ${record.fileId} 的更新时间无效`);
    }
    let directory: string;
    try {
      directory = getParentDirectory(record.relativePath);
    } catch {
      throw invalidSnapshot(`文件 ${record.fileId} 的相对路径无效`);
    }
    const directoryKey = toDirectoryKey(directory);
    if (typeof directoryKey !== 'string') {
      throw invalidSnapshot('目录比较键必须是字符串');
    }
    seenFileIds.add(record.fileId);
    const separatorIndex = record.relativePath.lastIndexOf(PATH_SEPARATOR);
    const filename = record.relativePath.slice(separatorIndex + 1);
    const fileNameKey = normalizeQueryText(filename);
    const typeKey = extractTypeKey(filename);
    const uniqueTagIds = [...new Set(record.tagIds.filter((tagId) => activeTagIds.has(tagId)))];
    prepared.push({
      fileId: record.fileId,
      relativePath: record.relativePath,
      relativePathKey: normalizeQueryText(record.relativePath),
      fileName: filename,
      fileNameKey,
      typeKey,
      updatedAt: record.updatedAt,
      updatedAtMs,
      modifiedAt: modifiedAt === null ? null : modifiedAt.text,
      modifiedAtMs: modifiedAt === null ? null : modifiedAt.ms,
      sizeText: size === null ? null : size.text,
      sizeBytes: size === null ? null : size.bytes,
      tagIds: uniqueTagIds,
      previewable: record.present,
      directoryKey,
      directoryTextKey: normalizeQueryText(directory),
      filenameKey: fileNameKey,
      titleKey:
        record.sourceTitle === undefined || record.sourceTitle.trim() === ''
          ? undefined
          : normalizeQueryText(record.sourceTitle),
    });
  }
  return prepared;
}

/** 建立在用标签标识到文件标识集合的反向索引。 */
function buildFileIdsByTagId(files: readonly PreparedFile[]): Map<string, Set<string>> {
  const fileIdsByTagId = new Map<string, Set<string>>();
  for (const file of files) {
    for (const tagId of file.tagIds) {
      const fileIds = fileIdsByTagId.get(tagId);
      if (fileIds === undefined) {
        fileIdsByTagId.set(tagId, new Set([file.fileId]));
      } else {
        fileIds.add(file.fileId);
      }
    }
  }
  return fileIdsByTagId;
}

/** 判断目录比较键是否等于给定目录或位于其后代；根目录包含项目内所有目录。 */
function isSameOrDescendantDirectory(directoryKey: string, spaceKey: string): boolean {
  if (spaceKey === ROOT_DIRECTORY_KEY) {
    return true;
  }
  return directoryKey === spaceKey || directoryKey.startsWith(`${spaceKey}${PATH_SEPARATOR}`);
}

/** 去掉目录查询值首尾的 `/`，使 `docs/` 与 `docs` 指向同一目录；根目录值归一为空串。 */
function trimDirectorySlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === PATH_SEPARATOR) {
    start += 1;
  }
  while (end > start && value[end - 1] === PATH_SEPARATOR) {
    end -= 1;
  }
  return value.slice(start, end);
}

/** 求两个文件标识集合的交集，遍历较小集合以减少比较次数。 */
function intersectFileIds(left: ReadonlySet<string>, right: ReadonlySet<string>): Set<string> {
  const smaller = left.size <= right.size ? left : right;
  const larger = left.size <= right.size ? right : left;
  const matched = new Set<string>();
  for (const fileId of smaller) {
    if (larger.has(fileId)) {
      matched.add(fileId);
    }
  }
  return matched;
}

/** 按条件树求值，返回命中的文件标识集合；条件树已通过共享层校验。 */
function evaluateNode(node: QueryNode, context: SearchContext): Set<string> {
  switch (node.kind) {
    case 'tag': {
      const matched = new Set<string>();
      const tagIds = context.tagIdsByName.get(normalizeQueryText(node.value.trim()));
      if (tagIds === undefined) {
        return matched;
      }
      for (const tagId of tagIds) {
        const fileIds = context.fileIdsByTagId.get(tagId);
        if (fileIds === undefined) {
          continue;
        }
        for (const fileId of fileIds) {
          matched.add(fileId);
        }
      }
      return matched;
    }
    case 'keyword': {
      const needle = normalizeQueryText(node.value);
      const matched = new Set<string>();
      for (const file of context.files) {
        if (
          file.filenameKey.includes(needle) ||
          file.directoryTextKey.includes(needle) ||
          (file.titleKey !== undefined && file.titleKey.includes(needle))
        ) {
          matched.add(file.fileId);
        }
      }
      return matched;
    }
    case 'space': {
      const trimmed = trimDirectorySlashes(node.value);
      const spaceKey =
        trimmed === ROOT_DIRECTORY_KEY ? ROOT_DIRECTORY_KEY : context.toDirectoryKey(trimmed);
      const matched = new Set<string>();
      for (const file of context.files) {
        if (isSameOrDescendantDirectory(file.directoryKey, spaceKey)) {
          matched.add(file.fileId);
        }
      }
      return matched;
    }
    case 'dir': {
      const dirKey = context.toDirectoryKey(trimDirectorySlashes(node.value));
      const matched = new Set<string>();
      for (const file of context.files) {
        if (file.directoryKey === dirKey) {
          matched.add(file.fileId);
        }
      }
      return matched;
    }
    case 'and': {
      let matched = evaluateNode(node.children[0], context);
      for (let index = 1; index < node.children.length && matched.size > 0; index += 1) {
        matched = intersectFileIds(matched, evaluateNode(node.children[index], context));
      }
      return matched;
    }
    case 'or': {
      const matched = new Set<string>();
      for (const child of node.children) {
        for (const fileId of evaluateNode(child, context)) {
          matched.add(fileId);
        }
      }
      return matched;
    }
    case 'not': {
      const excluded = evaluateNode(node.child, context);
      const matched = new Set<string>();
      for (const fileId of context.allFileIds) {
        if (!excluded.has(fileId)) {
          matched.add(fileId);
        }
      }
      return matched;
    }
  }
}

/** 比较两个文件标识，按 UTF-16 码元升序保证排序结果稳定且与地区无关。 */
function compareFileIds(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/** 比较两个数值，升序时返回负数表示前者在前。 */
function compareNumbers(left: number, right: number): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/** 比较两个大整数，升序时返回负数表示前者在前。 */
function compareBigInts(left: bigint, right: bigint): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/** 取文件在指定排序字段上的锚点值；大小与时间未知时为 null。 */
function sortAnchorValue(file: PreparedFile, sortBy: SearchSortBy): string | null {
  switch (sortBy) {
    case 'name':
      return file.fileName;
    case 'path':
      return file.relativePath;
    case 'type':
      return file.typeKey;
    case 'size':
      return file.sizeText;
    case 'modifiedAt':
      return file.modifiedAt;
    case 'updatedAt':
      return file.updatedAt;
  }
}

/**
 * 按排序字段与方向比较两个文件：名称、路径与类型按规范化比较键；
 * 大小与修改时间缺失时无论升降序都排在最后；所有平局按文件标识升序。
 */
function comparePreparedFiles(
  left: PreparedFile,
  right: PreparedFile,
  sortBy: SearchSortBy,
  sortOrder: SearchSortOrder,
): number {
  let diff = 0;
  switch (sortBy) {
    case 'name':
      diff = compareFileIds(left.fileNameKey, right.fileNameKey);
      break;
    case 'path':
      diff = compareFileIds(left.relativePathKey, right.relativePathKey);
      break;
    case 'type':
      diff = compareFileIds(left.typeKey, right.typeKey);
      break;
    case 'updatedAt':
      diff = compareNumbers(left.updatedAtMs, right.updatedAtMs);
      break;
    case 'size': {
      if (left.sizeBytes === null || right.sizeBytes === null) {
        if (left.sizeBytes === null && right.sizeBytes === null) {
          return compareFileIds(left.fileId, right.fileId);
        }
        return left.sizeBytes === null ? 1 : -1;
      }
      diff = compareBigInts(left.sizeBytes, right.sizeBytes);
      break;
    }
    case 'modifiedAt': {
      if (left.modifiedAtMs === null || right.modifiedAtMs === null) {
        if (left.modifiedAtMs === null && right.modifiedAtMs === null) {
          return compareFileIds(left.fileId, right.fileId);
        }
        return left.modifiedAtMs === null ? 1 : -1;
      }
      diff = compareNumbers(left.modifiedAtMs, right.modifiedAtMs);
      break;
    }
  }
  if (diff !== 0) {
    return sortOrder === 'asc' ? diff : -diff;
  }
  return compareFileIds(left.fileId, right.fileId);
}

/** 判断文件是否与锚点记录项一致：标识相同且排序字段值相等。 */
function matchesAnchorValue(
  file: PreparedFile,
  sortBy: SearchSortBy,
  anchorValue: string | null,
): boolean {
  const value = sortAnchorValue(file, sortBy);
  if (sortBy === 'updatedAt' || sortBy === 'modifiedAt') {
    if (value === null || anchorValue === null) {
      return value === anchorValue;
    }
    return Date.parse(value) === Date.parse(anchorValue);
  }
  return value === anchorValue;
}

/** 用分页最后一项的排序字段值、业务更新时间与文件标识生成绑定项目、条件、排序与索引代次的锚点。 */
function createAnchor(
  projectId: string,
  queryFingerprint: string,
  indexGeneration: number,
  sortBy: SearchSortBy,
  sortOrder: SearchSortOrder,
  file: PreparedFile,
): SearchAnchor {
  return {
    projectId,
    queryFingerprint,
    indexGeneration,
    sortBy,
    sortOrder,
    sortValue: sortAnchorValue(file, sortBy),
    updatedAt: file.updatedAt,
    fileId: file.fileId,
  };
}

/** 把预处理文件转换为对外结果项。 */
function toResultItem(file: PreparedFile): SearchResultItem {
  return {
    fileId: file.fileId,
    relativePath: file.relativePath,
    updatedAt: file.updatedAt,
    tagIds: [...file.tagIds],
    previewable: file.previewable,
  };
}

/**
 * 生成查询指纹：条件树，加上非根目录范围与无标签筛选。
 * 根目录（省略或空）与未启用无标签筛选属于默认作用域，不追加后缀，等价范围得到同一指纹。
 */
function buildQueryFingerprint(
  query: QueryNode | null,
  spaceKey: string,
  untagged: boolean,
): string {
  let fingerprint = serializeQuery(query);
  if (spaceKey !== ROOT_DIRECTORY_KEY) {
    fingerprint += `\u0000space:${JSON.stringify(spaceKey)}`;
  }
  if (untagged) {
    fingerprint += '\u0000untagged:true';
  }
  return fingerprint;
}

/** 每个项目服务最多保留一份预处理结果和最近一种排序，随快照引用失效。 */
export interface SearchCache {
  view?: {
    snapshot: SearchSnapshot;
    context: SearchContext;
    result?: { key: string; matched: PreparedFile[]; positions: Map<string, number> };
  };
}

/**
 * 在项目快照上执行条件树检索，返回一页结果与下一页锚点。
 *
 * 查询树为 null 表示空查询，浏览项目内全部可查询文件；项目范围由 request.projectId 强制限定，
 * 快照内其他项目或身份冲突的文件不会进入结果，也不参与否定条件的补集。目录范围 space 含自身与
 * 全部后代，省略或空为根目录（全部文件）；untagged 为 true 时只保留无标签文件，与查询和目录取交集。
 * 默认按原件修改时间降序（缺失修改时间排最后）、文件标识升序；可通过 sortBy 与 sortOrder 改变全局
 * 排序，通过 offset 跳页，或用 anchor 续读。旧式省略 sortBy/sortOrder/sortValue 的锚点仍按业务
 * 更新时间降序解释。分页锚点必须与当前项目、查询条件、目录范围、无标签筛选、排序方式及索引代次
 * 一致，否则抛出 ANCHOR_MISMATCH。
 */
export function searchFiles(snapshot: SearchSnapshot, request: SearchRequest, cache?: SearchCache): SearchPage {
  if (!isRecord(snapshot)) {
    throw invalidSnapshot('快照必须是对象');
  }
  assertSnapshotShape(snapshot);
  if (typeof request.projectId !== 'string' || request.projectId === '') {
    throw new SearchError('PROJECT_MISMATCH', '项目标识无效', STATUS_BAD_REQUEST);
  }
  if (snapshot.projectId !== request.projectId) {
    throw new SearchError('PROJECT_MISMATCH', '请求项目与数据快照不一致', STATUS_BAD_REQUEST);
  }

  let query: QueryNode | null;
  try {
    validateQuery(request.query);
    query = request.query;
  } catch (error) {
    throw new SearchError(
      'INVALID_QUERY',
      error instanceof Error ? error.message : '查询条件无效',
      STATUS_BAD_REQUEST,
    );
  }

  const limit = resolveLimit(request.limit);
  const sortBy = resolveSortBy(request.sortBy);
  const sortOrder = resolveSortOrder(request.sortOrder);
  const offset = resolveOffset(request.offset);
  const anchor = request.anchor === undefined ? undefined : parseAnchor(request.anchor);
  if (anchor !== undefined && offset !== undefined) {
    throw new SearchError('INVALID_OFFSET', '偏移量与翻页锚点不能同时使用', STATUS_BAD_REQUEST);
  }
  const spaceScope = resolveSpaceScope(request.space);
  const untagged = resolveUntagged(request.untagged);
  const toDirectoryKey = request.toDirectoryKey ?? normalizeQueryText;
  if (typeof toDirectoryKey !== 'function') {
    throw new SearchError('INVALID_QUERY', '目录比较键转换器必须是函数', STATUS_BAD_REQUEST);
  }
  const spaceKey =
    spaceScope === undefined || spaceScope === ROOT_DIRECTORY_KEY
      ? ROOT_DIRECTORY_KEY
      : toDirectoryKey(spaceScope);
  const queryFingerprint = buildQueryFingerprint(query, spaceKey, untagged);

  let view = cache?.view;
  if (view?.snapshot !== snapshot || view.context.toDirectoryKey !== toDirectoryKey) {
    const { tagIdsByName, activeTagIds } = collectActiveTags(snapshot, request.projectId);
    const files = prepareFiles(snapshot, request.projectId, activeTagIds, toDirectoryKey);
    const context: SearchContext = {
      files,
      allFileIds: new Set(files.map((file) => file.fileId)),
      tagIdsByName,
      fileIdsByTagId: buildFileIdsByTagId(files),
      toDirectoryKey,
    };
    view = { snapshot, context };
    if (cache) cache.view = view;
  }
  const key = JSON.stringify([queryFingerprint, sortBy, sortOrder]);
  if (view.result?.key !== key) {
    const { context } = view;
    const ids = query === null ? context.allFileIds : evaluateNode(query, context);
    const matched = context.files.filter((file) =>
      ids.has(file.fileId) && isSameOrDescendantDirectory(file.directoryKey, spaceKey) &&
      (!untagged || file.tagIds.length === 0),
    );
    matched.sort((left, right) => comparePreparedFiles(left, right, sortBy, sortOrder));
    const positions = new Map(matched.map((file, index) => [file.fileId, index]));
    view.result = { key, matched, positions };
  }
  const { matched, positions } = view.result;

  let startIndex = 0;
  if (anchor !== undefined) {
    if (anchor.projectId !== request.projectId) {
      throw anchorMismatch('翻页锚点属于其他项目，请从第一页重新查询');
    }
    if (anchor.queryFingerprint !== queryFingerprint) {
      throw anchorMismatch('查询条件已变化，请从第一页重新查询');
    }
    if (anchor.indexGeneration !== snapshot.indexGeneration) {
      throw anchorMismatch('索引已更新，请从第一页重新查询');
    }
    if (anchor.sortBy !== sortBy || anchor.sortOrder !== sortOrder) {
      throw anchorMismatch('排序方式已变化，请从第一页重新查询');
    }
    const anchorIndex = positions.get(anchor.fileId);
    if (anchorIndex === undefined || !matchesAnchorValue(matched[anchorIndex], sortBy, anchor.sortValue)) {
      throw anchorMismatch('翻页锚点不在当前结果中，请从第一页重新查询');
    }
    startIndex = anchorIndex + 1;
  } else if (offset !== undefined) {
    startIndex = offset;
  }

  const pageFiles = matched.slice(startIndex, startIndex + limit);
  const lastPageFile = pageFiles[pageFiles.length - 1];
  const nextAnchor =
    lastPageFile !== undefined && startIndex + pageFiles.length < matched.length
      ? createAnchor(
          request.projectId,
          queryFingerprint,
          snapshot.indexGeneration,
          sortBy,
          sortOrder,
          lastPageFile,
        )
      : null;

  return {
    projectId: request.projectId,
    indexGeneration: snapshot.indexGeneration,
    queryFingerprint,
    items: pageFiles.map(toResultItem),
    total: matched.length,
    limit,
    nextAnchor,
  };
}
