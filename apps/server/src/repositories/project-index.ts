/**
 * 项目关系投影：把内存中的项目快照写入七类关系表，并按项目读取供检索使用。
 *
 * 本模块只做 JSON 事实到 SQLite 关系投影的映射，不修改 JSON、不决定标签或文件归属。
 * 表结构见 apps/server/prisma/schema.prisma 与 docs/设计/索引与检索.md；不使用物理外键，
 * 所有查询与写入都显式限定 projectId。每次替换都在一个事务内完成，并推进索引代次。
 */

import { randomUUID } from 'node:crypto';

import {
  PrismaClient,
  type Prisma,
  type ProjectIndex as ProjectIndexRow,
  type Space as SpaceRow,
  type FileIndex as FileIndexRow,
  type TagIndex as TagIndexRow,
  type FileTag as FileTagRow,
  type TagGroup as TagGroupRow,
  type GroupMember as GroupMemberRow,
} from '@prisma/client';

import {
  MetadataValidationError,
  normalizeName,
  parseFileMetadata,
  parseProjectManifest,
  validateFileSet,
  type FileMetadata,
  type ProjectManifest,
} from '../lib/metadata.js';
import type { ProjectSnapshot } from './project-files.js';

/** 投影中的固定目录前缀：根目录。 */
const ROOT_DIRECTORY = '';

/** 相对路径的分隔符。 */
const PATH_SEPARATOR = '/';

/** 投影错误类别。 */
export type ProjectIndexErrorCode = 'INVALID_SNAPSHOT' | 'CONFLICT' | 'TRANSACTION_FAILED';

/** 投影输入不合法或与已有数据冲突时抛出。消息不包含绝对路径。 */
export class ProjectIndexError extends Error {
  /** 错误类别。 */
  readonly code: ProjectIndexErrorCode;

  constructor(code: ProjectIndexErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProjectIndexError';
    this.code = code;
  }
}

/** 投影中的项目摘要。 */
export interface ProjectIndexProjectRecord {
  /** 项目标识。 */
  projectId: string;
  /** 项目显示名。 */
  name: string;
  /** 元数据格式代次。 */
  formatVersion: number;
  /** 最近一次投影的清单修订号。 */
  manifestRevision: number;
  /** 索引代次，每次替换递增。 */
  indexGeneration: number;
  /** 清单业务更新时间（ISO 8601 UTC）。 */
  manifestUpdatedAt: string;
}

/** 投影中的空间记录（目录）。 */
export interface ProjectIndexSpaceRecord {
  /** 空间行标识。 */
  id: string;
  /** 所属项目。 */
  projectId: string;
  /** 目录比较键（NFKC + 小写后的相对目录路径）。 */
  directoryKey: string;
  /** 目录原始相对路径；根目录为空串。 */
  path: string;
  /** 父目录比较键；根目录为 null。 */
  parentKey: string | null;
  /** 显示名：目录最后一段，根目录为项目显示名。 */
  displayName: string;
}

/** 投影中的文件记录。 */
export interface ProjectIndexFileRecord {
  /** 文件标识。 */
  fileId: string;
  /** 所属项目。 */
  projectId: string;
  /** 原件相对路径原始写法。 */
  relativePath: string;
  /** 路径比较键（NFKC + 小写）。 */
  pathKey: string;
  /** 所在目录比较键；根层文件为空串。 */
  directoryKey: string;
  /** 文件名（相对路径最后一段）。 */
  fileName: string;
  /** 逐文件文档的内容修订号。 */
  revision: number;
  /** 业务更新时间（ISO 8601 UTC）。 */
  updatedAt: string;
  /** 最近确认的原件大小（十进制整数字符串）；无观察值为 null。 */
  sizeBytes: string | null;
  /** 最近确认的原件修改时间（ISO 8601 UTC）；无观察值为 null。 */
  modifiedAt: string | null;
  /** 原件当前是否在线。 */
  present: boolean;
  /** 网页采集页面标题；无来源为 null。 */
  sourceTitle: string | null;
  /** 网页采集标识；无来源为 null。 */
  captureId: string | null;
  /** 有效标签标识，按标识码元升序。 */
  tagIds: string[];
}

/** 投影中的标签记录；只包含在用标签。 */
export interface ProjectIndexTagRecord {
  /** 标签标识。 */
  tagId: string;
  /** 所属项目。 */
  projectId: string;
  /** 标签显示名。 */
  name: string;
  /** 名称比较键（NFKC + 小写）。 */
  nameKey: string;
}

/** 投影中的文件赋标记录。 */
export interface ProjectIndexFileTagRecord {
  /** 文件标识。 */
  fileId: string;
  /** 标签标识。 */
  tagId: string;
}

/** 投影中的快捷组记录。 */
export interface ProjectIndexGroupRecord {
  /** 快捷组标识。 */
  groupId: string;
  /** 所属项目。 */
  projectId: string;
  /** 快捷组显示名。 */
  name: string;
  /** 名称比较键（NFKC + 小写）。 */
  nameKey: string;
  /** 组序（清单数组下标）。 */
  groupOrder: number;
  /** 组内标签标识，按组内顺序排列。 */
  tagIds: string[];
}

/** 一次按项目读取得到的检索数据。 */
export interface ProjectIndexSnapshot {
  /** 项目摘要。 */
  project: ProjectIndexProjectRecord;
  /** 空间（目录）列表，根目录在最前。 */
  spaces: ProjectIndexSpaceRecord[];
  /** 文件列表，按业务更新时间降序、文件标识升序。 */
  files: ProjectIndexFileRecord[];
  /** 在用标签列表，按名称比较键升序。 */
  tags: ProjectIndexTagRecord[];
  /** 文件赋标列表，按文件标识、标签标识升序。 */
  fileTags: ProjectIndexFileTagRecord[];
  /** 快捷组列表，按组序升序。 */
  groups: ProjectIndexGroupRecord[];
}

/** 检索服务使用的标签记录形状（与 SearchTagRecord 对齐，不反向依赖业务服务）。 */
export interface ProjectIndexSearchTagRecord {
  /** 标签所属项目。 */
  projectId: string;
  /** 标签标识。 */
  id: string;
  /** 标签显示名。 */
  name: string;
  /** 是否已停用；投影只包含在用标签，因此固定为 false。 */
  retired: boolean;
}

/** 检索服务使用的文件记录形状（与 SearchFileRecord 对齐，不反向依赖业务服务）。 */
export interface ProjectIndexSearchFileRecord {
  /** 文件所属项目。 */
  projectId: string;
  /** 文件标识。 */
  fileId: string;
  /** 原件相对路径原始写法。 */
  relativePath: string;
  /** 当前有效的标签标识（已剔除停用标签引用），按标识升序。 */
  tagIds: string[];
  /** 业务更新时间（ISO 8601 UTC）。 */
  updatedAt: string;
  /** 网页采集页面标题；没有来源时不出现该字段。 */
  sourceTitle?: string;
  /** 原件当前是否在线。 */
  present: boolean;
}

/** 检索服务使用的项目快照形状（与 SearchSnapshot 对齐）。 */
export interface ProjectIndexSearchSnapshot {
  /** 项目标识。 */
  projectId: string;
  /** 索引代次，绑定翻页锚点。 */
  indexGeneration: number;
  /** 在用标签列表，按名称比较键升序。 */
  tags: ProjectIndexSearchTagRecord[];
  /** 文件列表，按业务更新时间降序、文件标识升序。 */
  files: ProjectIndexSearchFileRecord[];
}

/** 替换投影后的摘要结果。 */
export interface ProjectIndexReplaceResult {
  /** 项目标识。 */
  projectId: string;
  /** 本次投影的清单修订号。 */
  manifestRevision: number;
  /** 本次替换后的索引代次。 */
  indexGeneration: number;
  /** 写入的文件条数。 */
  fileCount: number;
  /** 写入的在用标签条数。 */
  tagCount: number;
  /** 写入的空间条数。 */
  spaceCount: number;
  /** 写入的快捷组条数。 */
  groupCount: number;
}

/**
 * 一次投影一致性核对的结果：`searchSnapshot` 由同一次读取构造，
 * 调用方可在 `consistent` 为真时直接交给检索执行器，无需再读一次库。
 */
export interface ProjectIndexInspection {
  /** 当前投影是否与给定快照逐字段一致；false 表示索引与 JSON 事实不同代，需要重建。 */
  consistent: boolean;
  /** 当前索引代次，用于返回给客户端与校验翻页锚点。 */
  indexGeneration: number;
  /** 当前投影的检索形状。 */
  searchSnapshot: ProjectIndexSearchSnapshot;
}

/** 写入前准备好的规范数据。 */
interface CanonicalProjection {
  manifest: ProjectManifest;
  files: FileMetadata[];
  missingIds: Set<string>;
}

/** 投影计划中的空间行；关系表自身的主键与时间列在写入时生成，不参与比较。 */
interface ProjectionSpacePlan {
  projectId: string;
  directoryKey: string;
  path: string;
  parentKey: string | null;
  displayName: string;
}

/** 投影计划中的文件行；主键复用文件标识。 */
interface ProjectionFilePlan {
  id: string;
  projectId: string;
  relativePath: string;
  pathKey: string;
  directoryKey: string;
  fileName: string;
  revision: number;
  businessUpdatedAt: Date;
  sizeBytes: bigint | null;
  modifiedAt: Date | null;
  present: boolean;
  sourceTitle: string | null;
  captureId: string | null;
}

/** 投影计划中的标签行；主键复用标签标识。 */
interface ProjectionTagPlan {
  id: string;
  projectId: string;
  name: string;
  nameKey: string;
}

/** 投影计划中的文件赋标行；关系表主键在写入时生成。 */
interface ProjectionFileTagPlan {
  projectId: string;
  fileId: string;
  tagId: string;
}

/** 投影计划中的快捷组行；主键复用组标识。 */
interface ProjectionGroupPlan {
  id: string;
  projectId: string;
  name: string;
  nameKey: string;
  groupOrder: number;
}

/** 投影计划中的快捷组成员行；关系表主键在写入时生成。 */
interface ProjectionGroupMemberPlan {
  projectId: string;
  groupId: string;
  tagId: string;
  position: number;
}

/** 由清单、文件与缺失标识推导出的完整投影；写入与一致性核对共用同一份构建结果。 */
interface ProjectionPlan {
  manifest: ProjectManifest;
  spaces: ProjectionSpacePlan[];
  files: ProjectionFilePlan[];
  tags: ProjectionTagPlan[];
  fileTags: ProjectionFileTagPlan[];
  groups: ProjectionGroupPlan[];
  groupMembers: ProjectionGroupMemberPlan[];
}

/** 一次按项目读取到的原始投影行。 */
interface RawProjectionRows {
  project: ProjectIndexRow;
  spaces: SpaceRow[];
  files: FileIndexRow[];
  tags: TagIndexRow[];
  fileTags: FileTagRow[];
  groups: TagGroupRow[];
  members: GroupMemberRow[];
}

/** 从相对路径取父目录；根层返回空串。 */
function parentDirectoryOf(relativePath: string): string {
  const separatorIndex = relativePath.lastIndexOf(PATH_SEPARATOR);
  return separatorIndex === -1 ? ROOT_DIRECTORY : relativePath.slice(0, separatorIndex);
}

/** 从相对路径取文件名。 */
function fileNameOf(relativePath: string): string {
  return relativePath.slice(relativePath.lastIndexOf(PATH_SEPARATOR) + 1);
}

/** 按 UTF-16 码元比较两个字符串，作为稳定排序。 */
function compareText(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/** 把日期字段转换为 ISO 8601 UTC 字符串。 */
function toIsoString(value: Date): string {
  return value.toISOString();
}

/** 将十进制大小字符串转换为 BigInt；非法或超出范围时抛出投影输入错误。 */
function parseSizeBytes(raw: string, fileId: string): bigint {
  try {
    return BigInt(raw);
  } catch (error) {
    throw new ProjectIndexError('INVALID_SNAPSHOT', `文件大小不是合法的十进制整数：${fileId}`, {
      cause: error,
    });
  }
}

/** 把元数据校验问题转换为投影输入错误。 */
function asSnapshotError(error: unknown): ProjectIndexError {
  if (error instanceof ProjectIndexError) {
    return error;
  }
  if (error instanceof MetadataValidationError) {
    const first = error.issues[0];
    const detail = first === undefined ? error.message : `${first.path}：${first.message}`;
    return new ProjectIndexError('INVALID_SNAPSHOT', `快照不合法：${detail}`, { cause: error });
  }
  if (error instanceof Error) {
    return new ProjectIndexError('INVALID_SNAPSHOT', `快照不合法：${error.message}`, { cause: error });
  }
  return new ProjectIndexError('INVALID_SNAPSHOT', '快照不合法', { cause: error });
}

/** 规范化并校验写入快照：清单、文件、引用与缺失标识。 */
function canonicalizeSnapshot(snapshot: ProjectSnapshot): CanonicalProjection {
  if (typeof snapshot !== 'object' || snapshot === null) {
    throw new ProjectIndexError('INVALID_SNAPSHOT', '快照必须为对象');
  }
  let manifest: ProjectManifest;
  let files: FileMetadata[];
  try {
    manifest = parseProjectManifest(snapshot.manifest);
    if (!Array.isArray(snapshot.files)) {
      throw new ProjectIndexError('INVALID_SNAPSHOT', '快照的 files 必须为数组');
    }
    files = snapshot.files.map((file, index) => {
      try {
        return parseFileMetadata(file);
      } catch (error) {
        if (error instanceof MetadataValidationError) {
          const first = error.issues[0];
          const detail = first === undefined ? error.message : `${first.path}：${first.message}`;
          throw new ProjectIndexError('INVALID_SNAPSHOT', `files[${index}] 不合法：${detail}`, {
            cause: error,
          });
        }
        throw error;
      }
    });
  } catch (error) {
    throw asSnapshotError(error);
  }

  const fileSetIssues = validateFileSet(manifest, files);
  if (fileSetIssues.length > 0) {
    const first = fileSetIssues[0];
    const detail = first === undefined ? '' : `${first.path}：${first.message}`;
    throw new ProjectIndexError('INVALID_SNAPSHOT', `快照引用不一致${detail}`);
  }

  if (!Array.isArray(snapshot.missingIds)) {
    throw new ProjectIndexError('INVALID_SNAPSHOT', '快照的 missingIds 必须为数组');
  }
  const knownFileIds = new Set(files.map((file) => file.fileId));
  const missingIds = new Set<string>();
  for (const missingId of snapshot.missingIds) {
    if (typeof missingId !== 'string' || !knownFileIds.has(missingId)) {
      throw new ProjectIndexError('INVALID_SNAPSHOT', 'missingIds 包含未知的文件标识');
    }
    missingIds.add(missingId);
  }

  return { manifest, files, missingIds };
}

/** 由文件列表推导空间（目录）集合，并检查比较键冲突。 */
function buildSpaces(
  manifest: ProjectManifest,
  files: readonly FileMetadata[],
): ProjectionSpacePlan[] {
  const pathByKey = new Map<string, string>();
  const collect = (directoryPath: string): void => {
    const directoryKey = normalizeName(directoryPath);
    const existing = pathByKey.get(directoryKey);
    if (existing !== undefined && existing !== directoryPath) {
      throw new ProjectIndexError(
        'CONFLICT',
        `目录比较键冲突：${existing} 与 ${directoryPath}`,
      );
    }
    pathByKey.set(directoryKey, directoryPath);
  };
  collect(ROOT_DIRECTORY);
  for (const file of files) {
    let current = parentDirectoryOf(file.relativePath);
    while (current !== ROOT_DIRECTORY) {
      collect(current);
      current = parentDirectoryOf(current);
    }
  }

  const paths = [...pathByKey.values()].sort((left, right) => {
    if (left === right) {
      return 0;
    }
    if (left === ROOT_DIRECTORY) {
      return -1;
    }
    if (right === ROOT_DIRECTORY) {
      return 1;
    }
    return compareText(normalizeName(left), normalizeName(right));
  });

  return paths.map((directoryPath) => {
    const directoryKey = normalizeName(directoryPath);
    const parentDirectory = parentDirectoryOf(directoryPath);
    return {
      projectId: manifest.projectId,
      directoryKey,
      path: directoryPath,
      parentKey:
        directoryPath === ROOT_DIRECTORY ? null : normalizeName(parentDirectory),
      displayName:
        directoryPath === ROOT_DIRECTORY ? manifest.name : fileNameOf(directoryPath),
    };
  });
}

/**
 * 由已规范化的快照推导完整投影：空间、文件、在用标签、有效赋标、快捷组与组成员。
 * 写入与一致性核对共用本函数，保证两处对「当前 JSON 事实应投影成什么」有同一份定义。
 * 任何身份、引用或比较键冲突都在此抛出，不产生部分结果。
 */
function buildProjectionPlan(projection: CanonicalProjection): ProjectionPlan {
  const { manifest, files, missingIds } = projection;

  // 检查派生比较键冲突：路径、目录与采集标识的规范化比较键在项目内必须唯一。
  const pathKeyToRaw = new Map<string, string>();
  for (const file of files) {
    const pathKey = normalizeName(file.relativePath);
    const existing = pathKeyToRaw.get(pathKey);
    if (existing !== undefined && existing !== file.relativePath) {
      throw new ProjectIndexError('CONFLICT', `路径比较键冲突：${existing} 与 ${file.relativePath}`);
    }
    pathKeyToRaw.set(pathKey, file.relativePath);
  }
  const captureIdToFile = new Map<string, string>();
  for (const file of files) {
    const captureId = file.source?.captureId;
    if (captureId === undefined) {
      continue;
    }
    const existing = captureIdToFile.get(captureId);
    if (existing !== undefined) {
      throw new ProjectIndexError('CONFLICT', `采集标识重复：${captureId}`);
    }
    captureIdToFile.set(captureId, file.fileId);
  }
  const spaces = buildSpaces(manifest, files);

  const activeTags = manifest.tags.filter((tag) => !tag.retired);
  const activeTagIds = new Set(activeTags.map((tag) => tag.id));
  for (const group of manifest.groups) {
    for (const tagId of group.tagIds) {
      if (!activeTagIds.has(tagId)) {
        throw new ProjectIndexError(
          'INVALID_SNAPSHOT',
          `快捷组引用了非在用标签：${group.name}`,
        );
      }
    }
  }

  const tags: ProjectionTagPlan[] = activeTags.map((tag) => ({
    id: tag.id,
    projectId: manifest.projectId,
    name: tag.name,
    nameKey: normalizeName(tag.name),
  }));

  const fileRows: ProjectionFilePlan[] = files.map((file) => ({
    id: file.fileId,
    projectId: manifest.projectId,
    relativePath: file.relativePath,
    pathKey: normalizeName(file.relativePath),
    directoryKey: normalizeName(parentDirectoryOf(file.relativePath)),
    fileName: fileNameOf(file.relativePath),
    revision: file.revision,
    businessUpdatedAt: new Date(file.updatedAt),
    sizeBytes:
      file.observation === undefined
        ? null
        : parseSizeBytes(file.observation.sizeBytes, file.fileId),
    modifiedAt: file.observation === undefined ? null : new Date(file.observation.modifiedAt),
    present: !missingIds.has(file.fileId),
    sourceTitle: file.source?.title ?? null,
    captureId: file.source?.captureId ?? null,
  }));

  const fileTagRows: ProjectionFileTagPlan[] = [];
  const fileTagPairs = new Set<string>();
  for (const file of files) {
    for (const tagId of file.tagIds) {
      if (!activeTagIds.has(tagId)) {
        // 指向不存在标签的引用属于数据异常，直接拒绝；指向已停用标签的旧引用不进入投影。
        if (!manifest.tags.some((tag) => tag.id === tagId)) {
          throw new ProjectIndexError('INVALID_SNAPSHOT', `文件引用了未知标签：${file.fileId}`);
        }
        continue;
      }
      const pairKey = `${file.fileId}:${tagId}`;
      if (fileTagPairs.has(pairKey)) {
        continue;
      }
      fileTagPairs.add(pairKey);
      fileTagRows.push({
        projectId: manifest.projectId,
        fileId: file.fileId,
        tagId,
      });
    }
  }

  const groups: ProjectionGroupPlan[] = manifest.groups.map((group, index) => ({
    id: group.id,
    projectId: manifest.projectId,
    name: group.name,
    nameKey: normalizeName(group.name),
    groupOrder: index,
  }));
  const groupMembers: ProjectionGroupMemberPlan[] = [];
  for (const group of manifest.groups) {
    group.tagIds.forEach((tagId, position) => {
      groupMembers.push({
        projectId: manifest.projectId,
        groupId: group.id,
        tagId,
        position,
      });
    });
  }

  return {
    manifest,
    spaces,
    files: fileRows,
    tags,
    fileTags: fileTagRows,
    groups,
    groupMembers,
  };
}

/** 读取某项目在七类关系表中的全部当前行；项目行不存在时返回 null，不再读取其余表。 */
async function readRawProjectionRows(
  prisma: PrismaClient,
  projectId: string,
): Promise<RawProjectionRows | null> {
  const project = await prisma.projectIndex.findUnique({ where: { id: projectId } });
  if (project === null) {
    return null;
  }
  const [spaces, files, tags, fileTags, groups, members] = await Promise.all([
    prisma.space.findMany({
      where: { projectId },
      orderBy: [{ directoryKey: 'asc' }],
    }),
    prisma.fileIndex.findMany({
      where: { projectId },
      orderBy: [{ businessUpdatedAt: 'desc' }, { id: 'asc' }],
    }),
    prisma.tagIndex.findMany({
      where: { projectId },
      orderBy: [{ nameKey: 'asc' }, { id: 'asc' }],
    }),
    prisma.fileTag.findMany({
      where: { projectId },
      orderBy: [{ fileId: 'asc' }, { tagId: 'asc' }],
    }),
    prisma.tagGroup.findMany({
      where: { projectId },
      orderBy: [{ groupOrder: 'asc' }],
    }),
    prisma.groupMember.findMany({
      where: { projectId },
      orderBy: [{ groupId: 'asc' }, { position: 'asc' }],
    }),
  ]);
  return { project, spaces, files, tags, fileTags, groups, members };
}

/** 把原始投影行整理为按项目读取的规范形状；顺序与读取时的排序保持一致。 */
function toIndexSnapshot(rows: RawProjectionRows): ProjectIndexSnapshot {
  const { project, spaces: spaceRows, files: fileRows, tags: tagRows, fileTags: fileTagRows, groups: groupRows, members: memberRows } = rows;

  const tagIdsByFile = new Map<string, string[]>();
  for (const row of fileTagRows) {
    const list = tagIdsByFile.get(row.fileId);
    if (list === undefined) {
      tagIdsByFile.set(row.fileId, [row.tagId]);
    } else {
      list.push(row.tagId);
    }
  }
  const tagIdsByGroup = new Map<string, string[]>();
  for (const row of memberRows) {
    const list = tagIdsByGroup.get(row.groupId);
    if (list === undefined) {
      tagIdsByGroup.set(row.groupId, [row.tagId]);
    } else {
      list.push(row.tagId);
    }
  }
  // 组成员按组内序位排列，而不是依赖读取时的分组顺序。
  const positionByGroupMember = new Map<string, number>();
  for (const row of memberRows) {
    positionByGroupMember.set(`${row.groupId}:${row.tagId}`, row.position);
  }
  for (const [groupId, list] of tagIdsByGroup) {
    list.sort((left, right) => {
      const leftPosition = positionByGroupMember.get(`${groupId}:${left}`) ?? 0;
      const rightPosition = positionByGroupMember.get(`${groupId}:${right}`) ?? 0;
      return leftPosition - rightPosition;
    });
  }

  const spaces: ProjectIndexSpaceRecord[] = spaceRows
    .map((row) => ({
      id: row.id,
      projectId: row.projectId,
      directoryKey: row.directoryKey,
      path: row.path,
      parentKey: row.parentKey,
      displayName: row.displayName,
    }))
    .sort((left, right) => {
      if (left.path === right.path) {
        return 0;
      }
      if (left.path === ROOT_DIRECTORY) {
        return -1;
      }
      if (right.path === ROOT_DIRECTORY) {
        return 1;
      }
      return compareText(left.directoryKey, right.directoryKey);
    });

  const files: ProjectIndexFileRecord[] = fileRows.map((row) => ({
    fileId: row.id,
    projectId: row.projectId,
    relativePath: row.relativePath,
    pathKey: row.pathKey,
    directoryKey: row.directoryKey,
    fileName: row.fileName,
    revision: row.revision,
    updatedAt: toIsoString(row.businessUpdatedAt),
    sizeBytes: row.sizeBytes === null ? null : row.sizeBytes.toString(),
    modifiedAt: row.modifiedAt === null ? null : toIsoString(row.modifiedAt),
    present: row.present,
    sourceTitle: row.sourceTitle,
    captureId: row.captureId,
    tagIds: [...(tagIdsByFile.get(row.id) ?? [])].sort(compareText),
  }));

  const tags: ProjectIndexTagRecord[] = tagRows.map((row) => ({
    tagId: row.id,
    projectId: row.projectId,
    name: row.name,
    nameKey: row.nameKey,
  }));

  const fileTags: ProjectIndexFileTagRecord[] = fileTagRows.map((row) => ({
    fileId: row.fileId,
    tagId: row.tagId,
  }));

  const groups: ProjectIndexGroupRecord[] = groupRows.map((row) => ({
    groupId: row.id,
    projectId: row.projectId,
    name: row.name,
    nameKey: row.nameKey,
    groupOrder: row.groupOrder,
    tagIds: tagIdsByGroup.get(row.id) ?? [],
  }));

  return {
    project: {
      projectId: project.id,
      name: project.name,
      formatVersion: project.formatVersion,
      manifestRevision: project.manifestRevision,
      indexGeneration: project.indexGeneration,
      manifestUpdatedAt: toIsoString(project.manifestUpdatedAt),
    },
    spaces,
    files,
    tags,
    fileTags,
    groups,
  };
}

/** 把规范形状转换为检索服务直接消费的快照形状。 */
function toSearchSnapshot(snapshot: ProjectIndexSnapshot): ProjectIndexSearchSnapshot {
  return {
    projectId: snapshot.project.projectId,
    indexGeneration: snapshot.project.indexGeneration,
    tags: snapshot.tags.map((tag) => ({
      projectId: tag.projectId,
      id: tag.tagId,
      name: tag.name,
      retired: false,
    })),
    files: snapshot.files.map((file) => {
      const record: ProjectIndexSearchFileRecord = {
        projectId: file.projectId,
        fileId: file.fileId,
        relativePath: file.relativePath,
        tagIds: [...file.tagIds],
        updatedAt: file.updatedAt,
        present: file.present,
      };
      if (file.sourceTitle !== null) {
        record.sourceTitle = file.sourceTitle;
      }
      return record;
    }),
  };
}

/**
 * 判断投影行是否与计划逐项一致；一致返回 true，任何差异都返回 false。
 * 组成员按（组, 标签）配对且序位相等比较，与读取顺序无关；不在计划中的额外行会被数量检查拦下。
 */
function projectionMatches(rows: RawProjectionRows, plan: ProjectionPlan): boolean {
  const manifest = plan.manifest;
  const project = rows.project;
  if (
    project.id !== manifest.projectId ||
    project.name !== manifest.name ||
    project.formatVersion !== manifest.formatVersion ||
    project.manifestRevision !== manifest.revision ||
    project.manifestUpdatedAt.getTime() !== Date.parse(manifest.updatedAt)
  ) {
    return false;
  }

  if (rows.spaces.length !== plan.spaces.length) {
    return false;
  }
  const spaceByKey = new Map(rows.spaces.map((row) => [row.directoryKey, row]));
  for (const space of plan.spaces) {
    const row = spaceByKey.get(space.directoryKey);
    if (
      row === undefined ||
      row.projectId !== space.projectId ||
      row.path !== space.path ||
      row.parentKey !== space.parentKey ||
      row.displayName !== space.displayName
    ) {
      return false;
    }
  }

  if (rows.files.length !== plan.files.length) {
    return false;
  }
  const fileById = new Map(rows.files.map((row) => [row.id, row]));
  for (const file of plan.files) {
    const row = fileById.get(file.id);
    if (
      row === undefined ||
      row.projectId !== file.projectId ||
      row.relativePath !== file.relativePath ||
      row.pathKey !== file.pathKey ||
      row.directoryKey !== file.directoryKey ||
      row.fileName !== file.fileName ||
      row.revision !== file.revision ||
      row.businessUpdatedAt.getTime() !== file.businessUpdatedAt.getTime() ||
      (row.sizeBytes === null ? null : row.sizeBytes.toString()) !==
        (file.sizeBytes === null ? null : file.sizeBytes.toString()) ||
      (row.modifiedAt === null ? null : row.modifiedAt.getTime()) !==
        (file.modifiedAt === null ? null : file.modifiedAt.getTime()) ||
      row.present !== file.present ||
      row.sourceTitle !== file.sourceTitle ||
      row.captureId !== file.captureId
    ) {
      return false;
    }
  }

  if (rows.tags.length !== plan.tags.length) {
    return false;
  }
  const tagById = new Map(rows.tags.map((row) => [row.id, row]));
  for (const tag of plan.tags) {
    const row = tagById.get(tag.id);
    if (
      row === undefined ||
      row.projectId !== tag.projectId ||
      row.name !== tag.name ||
      row.nameKey !== tag.nameKey
    ) {
      return false;
    }
  }

  if (rows.fileTags.length !== plan.fileTags.length) {
    return false;
  }
  const indexedFileTagPairs = new Set(
    rows.fileTags.map((row) => `${row.projectId}:${row.fileId}:${row.tagId}`),
  );
  if (indexedFileTagPairs.size !== plan.fileTags.length) {
    return false;
  }
  for (const pair of plan.fileTags) {
    if (!indexedFileTagPairs.has(`${pair.projectId}:${pair.fileId}:${pair.tagId}`)) {
      return false;
    }
  }

  if (rows.groups.length !== plan.groups.length) {
    return false;
  }
  const groupById = new Map(rows.groups.map((row) => [row.id, row]));
  for (const group of plan.groups) {
    const row = groupById.get(group.id);
    if (
      row === undefined ||
      row.projectId !== group.projectId ||
      row.name !== group.name ||
      row.nameKey !== group.nameKey ||
      row.groupOrder !== group.groupOrder
    ) {
      return false;
    }
  }

  if (rows.members.length !== plan.groupMembers.length) {
    return false;
  }
  const memberPositions = new Map(
    rows.members.map((row) => [
      `${row.projectId}:${row.groupId}:${row.tagId}`,
      row.position,
    ]),
  );
  if (memberPositions.size !== plan.groupMembers.length) {
    return false;
  }
  for (const member of plan.groupMembers) {
    if (
      memberPositions.get(`${member.projectId}:${member.groupId}:${member.tagId}`) !==
      member.position
    ) {
      return false;
    }
  }

  return true;
}

/**
 * 项目关系投影访问入口。调用方注入 PrismaClient，实例本身不保存连接状态；
 * 替换以单个事务完成，读取始终限定项目。
 */
export class ProjectIndex {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  /**
   * 按项目整体替换投影：在同一事务内删除该项目旧投影、写入清单与文件的新投影，
   * 并把索引代次加一。任何身份、引用或比较键冲突都在写入前拒绝，事务失败时旧投影保持。
   */
  async replace(snapshot: ProjectSnapshot): Promise<ProjectIndexReplaceResult> {
    const projection = canonicalizeSnapshot(snapshot);
    const plan = buildProjectionPlan(projection);
    const { manifest } = plan;
    const projectId = manifest.projectId;

    try {
      return await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const existing = await tx.projectIndex.findUnique({ where: { id: projectId } });
      const indexGeneration = existing === null ? 1 : existing.indexGeneration + 1;

      await deleteProjectProjection(tx, projectId);

      await tx.space.createMany({
        data: plan.spaces.map((space) => ({ id: randomUUID(), ...space })),
      });
      if (plan.files.length > 0) {
        await tx.fileIndex.createMany({ data: plan.files });
      }
      if (plan.tags.length > 0) {
        await tx.tagIndex.createMany({ data: plan.tags });
      }
      if (plan.fileTags.length > 0) {
        await tx.fileTag.createMany({
          data: plan.fileTags.map((pair) => ({ id: randomUUID(), ...pair })),
        });
      }
      if (plan.groups.length > 0) {
        await tx.tagGroup.createMany({ data: plan.groups });
      }
      if (plan.groupMembers.length > 0) {
        await tx.groupMember.createMany({
          data: plan.groupMembers.map((member) => ({ id: randomUUID(), ...member })),
        });
      }

      const projectData = {
        name: manifest.name,
        formatVersion: manifest.formatVersion,
        manifestRevision: manifest.revision,
        indexGeneration,
        manifestUpdatedAt: new Date(manifest.updatedAt),
      };
      await tx.projectIndex.upsert({
        where: { id: projectId },
        create: { id: projectId, ...projectData },
        update: projectData,
      });

      return {
        projectId,
        manifestRevision: manifest.revision,
        indexGeneration,
        fileCount: plan.files.length,
        tagCount: plan.tags.length,
        spaceCount: plan.spaces.length,
        groupCount: plan.groups.length,
      };
      });
    } catch (error) {
      if (error instanceof ProjectIndexError) {
        throw error;
      }
      const code =
        typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
          ? `（${error.code}）`
          : '';
      throw new ProjectIndexError('TRANSACTION_FAILED', `替换项目投影失败，事务已回滚${code}`, {
        cause: error,
      });
    }
  }

  /**
   * 按项目读取投影数据；项目没有投影时返回 null。
   * 返回的字段名与元数据模型对齐，可直接作为检索服务的只读输入。
   */
  async readProject(projectId: string): Promise<ProjectIndexSnapshot | null> {
    const rows = await readRawProjectionRows(this.prisma, projectId);
    return rows === null ? null : toIndexSnapshot(rows);
  }

  /**
   * 按项目读取检索服务直接消费的快照形状：顶层给出 projectId 与 indexGeneration，
   * 文件显式携带 present 与有效 tagIds，标签只包含在用项。
   * 项目没有投影时返回 null。
   */
  async readSearchSnapshot(projectId: string): Promise<ProjectIndexSearchSnapshot | null> {
    const rows = await readRawProjectionRows(this.prisma, projectId);
    return rows === null ? null : toSearchSnapshot(toIndexSnapshot(rows));
  }

  /**
   * 核对当前关系投影是否与给定快照逐字段一致，只读取一次关系库。
   *
   * 除清单修订、文件修订、路径与在线状态外，内容里任何会影响查询或展示的字段
   * （标签显示名、文件大小/修改时间/来源标题、组序、组成员及其顺序、有效赋标与孤立关联）
   * 不一致都判定为不可用，必须由调用方显式重建，不能继续用旧索引。
   * 项目没有投影时返回 null。
   */
  async inspect(snapshot: ProjectSnapshot): Promise<ProjectIndexInspection | null> {
    const plan = buildProjectionPlan(canonicalizeSnapshot(snapshot));
    const rows = await readRawProjectionRows(this.prisma, plan.manifest.projectId);
    if (rows === null) {
      return null;
    }
    const indexed = toIndexSnapshot(rows);
    return {
      consistent: projectionMatches(rows, plan),
      indexGeneration: indexed.project.indexGeneration,
      searchSnapshot: toSearchSnapshot(indexed),
    };
  }
}

/** 删除某项目在七类关系表中的全部旧投影（限定项目，不影响其他项目）。 */
async function deleteProjectProjection(tx: Prisma.TransactionClient, projectId: string): Promise<void> {
  await tx.groupMember.deleteMany({ where: { projectId } });
  await tx.tagGroup.deleteMany({ where: { projectId } });
  await tx.fileTag.deleteMany({ where: { projectId } });
  await tx.tagIndex.deleteMany({ where: { projectId } });
  await tx.fileIndex.deleteMany({ where: { projectId } });
  await tx.space.deleteMany({ where: { projectId } });
}
