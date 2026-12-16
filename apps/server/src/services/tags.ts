/**
 * 标签、快捷组与文件赋标的领域纯函数。
 *
 * 本模块只计算新的清单与逐文件元数据：不读写磁盘、不访问数据库、不持有项目状态，
 * 也不修改任何入参。所有可预期失败抛出 `TagOperationError`，携带错误类别、HTTP 状态码
 * 与中文消息，由接入层统一转换为响应。
 *
 * 规则依据见 docs/设计/元数据模型.md 与 docs/设计/写入与恢复.md：
 * - 标签与快捷组名按 `normalizeName` 的比较键判重，保留显示写法；显式改名遇到同名直接拒绝。
 * - 标签停用保留词典项、移出所有快捷组；文件中指向已停用标签的旧引用读取时不可见，
 *   在该文件下次实际保存时剔除。指向不存在标识的引用属于数据异常，直接拒绝。
 * - 每个变更都核对调用者所见修订；没有语义变化时返回原对象与 `changed: false`，不推进修订。
 */

import { randomUUID } from 'node:crypto';

import {
  MetadataValidationError,
  normalizeDisplayName,
  normalizeName,
  parseFileMetadata,
  parseProjectManifest,
  type FileMetadata,
  type ProjectManifest,
  type Tag,
  type TagGroup,
} from '../lib/metadata.js';

/** 业务错误可用的 HTTP 状态码。 */
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

/** 标签与快捷组领域操作的可预期错误类别。 */
export type TagOperationErrorCode =
  | 'INVALID_INPUT'
  | 'REVISION_CONFLICT'
  | 'TAG_NOT_FOUND'
  | 'TAG_NAME_CONFLICT'
  | 'TAG_RETIRED'
  | 'UNKNOWN_TAG_REFERENCE'
  | 'PROJECT_MISMATCH'
  | 'GROUP_NOT_FOUND'
  | 'GROUP_NAME_CONFLICT';

/** 每个错误类别对应的 HTTP 状态码，供接入层统一映射。 */
const ERROR_STATUS_CODES: Readonly<Record<TagOperationErrorCode, number>> = {
  INVALID_INPUT: HTTP_BAD_REQUEST,
  REVISION_CONFLICT: HTTP_CONFLICT,
  TAG_NOT_FOUND: HTTP_NOT_FOUND,
  TAG_NAME_CONFLICT: HTTP_CONFLICT,
  TAG_RETIRED: HTTP_CONFLICT,
  UNKNOWN_TAG_REFERENCE: HTTP_CONFLICT,
  PROJECT_MISMATCH: HTTP_CONFLICT,
  GROUP_NOT_FOUND: HTTP_NOT_FOUND,
  GROUP_NAME_CONFLICT: HTTP_CONFLICT,
};

/** 标签与快捷组领域操作的可预期错误，中文消息可直接展示给用户。 */
export class TagOperationError extends Error {
  /** 错误类别，供调用方区分名称冲突、修订冲突、未找到等情况。 */
  readonly code: TagOperationErrorCode;

  /** 建议的 HTTP 状态码，接入层可直接使用。 */
  readonly statusCode: number;

  constructor(code: TagOperationErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'TagOperationError';
    this.code = code;
    this.statusCode = ERROR_STATUS_CODES[code];
  }
}

/** 仅改清单的操作结果；`changed` 为 false 时 `manifest` 就是传入的原对象。 */
export interface ManifestMutationResult {
  manifest: ProjectManifest;
  changed: boolean;
}

/** 新增、改名或停用标签的结果。 */
export interface TagMutationResult extends ManifestMutationResult {
  /** 操作涉及的标签；未变更时为当前清单中的该标签。 */
  tag: Tag;
}

/** 新增或改名快捷组的结果。 */
export interface GroupMutationResult extends ManifestMutationResult {
  /** 操作涉及的快捷组；未变更时为当前清单中的该组。 */
  group: TagGroup;
}

/** 删除快捷组的结果。 */
export interface GroupRemovalResult extends ManifestMutationResult {
  /** 被删除的快捷组。 */
  group: TagGroup;
}

/** 仅改单个文件赋标的结果；`changed` 为 false 时 `file` 就是传入的原对象。 */
export interface FileMutationResult {
  file: FileMetadata;
  changed: boolean;
}

/** 新增标签的入参。 */
export interface CreateTagInput {
  /** 标签显示名；去首尾空白并拒绝空值与控制字符。 */
  name: string;
  /** 调用者所见的项目清单修订，必须与当前一致。 */
  expectedRevision: number;
  /** 本次变更的 UTC 时间，缺省取当前时间。 */
  now?: Date;
}

/** 标签改名的入参。 */
export interface RenameTagInput {
  tagId: string;
  name: string;
  expectedRevision: number;
  now?: Date;
}

/** 标签停用的入参。 */
export interface RetireTagInput {
  tagId: string;
  expectedRevision: number;
  now?: Date;
}

/** 新增快捷组的入参。 */
export interface CreateGroupInput {
  name: string;
  /** 组成员，按展示顺序排列且不重复；省略时为空组。 */
  tagIds?: readonly string[];
  expectedRevision: number;
  now?: Date;
}

/** 快捷组改名的入参。 */
export interface RenameGroupInput {
  groupId: string;
  name: string;
  expectedRevision: number;
  now?: Date;
}

/** 替换快捷组成员的入参；数组顺序即组内展示顺序。 */
export interface SetGroupTagsInput {
  groupId: string;
  tagIds: readonly string[];
  expectedRevision: number;
  now?: Date;
}

/** 重排快捷组的入参；必须给出全部现有组标识的一个排列。 */
export interface ReorderGroupsInput {
  groupIds: readonly string[];
  expectedRevision: number;
  now?: Date;
}

/** 删除快捷组的入参。 */
export interface DeleteGroupInput {
  groupId: string;
  expectedRevision: number;
  now?: Date;
}

/** 文件赋标的公共修订参数。 */
export interface FileMutationRevisions {
  expectedManifestRevision: number;
  expectedFileRevision: number;
  now?: Date;
}

/** 向文件追加标签的入参。 */
export interface AssignTagsToFileInput extends FileMutationRevisions {
  tagIds: readonly string[];
}

/** 从文件移除标签的入参。 */
export interface RemoveTagsFromFileInput extends FileMutationRevisions {
  tagIds: readonly string[];
}

/** 替换文件全部在用标签的入参。 */
export interface SetFileTagsInput extends FileMutationRevisions {
  tagIds: readonly string[];
}

/** 按标签名给文件赋标的入参。 */
export interface AssignTagNamesToFileInput extends FileMutationRevisions {
  /** 手动输入的标签名；不存在的名称会新建标签，重复名称只处理一次。 */
  names: readonly string[];
}

/** 按快捷组给文件赋标的入参。 */
export interface AssignGroupToFileInput extends FileMutationRevisions {
  groupId: string;
}

/** 按标签名赋标的结果；清单与文件分别报告是否变化。 */
export interface AssignTagNamesResult {
  /** 变更后的清单；清单未变化时为传入的原对象。 */
  manifest: ProjectManifest;
  /** 变更后的文件；文件未变化时为传入的原对象。 */
  file: FileMetadata;
  /** 本次赋标涉及的在用标签，按输入名称去重后的顺序排列。 */
  tags: Tag[];
  manifestChanged: boolean;
  fileChanged: boolean;
}

/** 逐文件操作的内部上下文：已规范化的清单、文件以及原始入参。 */
interface FileContext {
  manifest: ProjectManifest;
  file: FileMetadata;
  originalManifest: ProjectManifest;
  originalFile: FileMetadata;
}

/** 构造无效输入错误。 */
function invalidInput(message: string, cause?: unknown): TagOperationError {
  return new TagOperationError('INVALID_INPUT', message, { cause });
}

/** 把元数据校验错误转换为本模块的错误，保留首个问题的中文描述。 */
function wrapMetadataError(error: unknown, label: string): TagOperationError {
  if (error instanceof MetadataValidationError) {
    const first = error.issues[0];
    const detail = first === undefined ? error.message : first.message;
    return invalidInput(`${label}不合法：${detail}`, error);
  }
  if (error instanceof TagOperationError) {
    return error;
  }
  return invalidInput(`${label}不合法`, error);
}

/** 校验并规范化清单；输入不合法时抛出 TagOperationError。 */
function readManifest(manifest: ProjectManifest): ProjectManifest {
  try {
    return parseProjectManifest(manifest);
  } catch (error) {
    throw wrapMetadataError(error, '项目清单');
  }
}

/** 校验并规范化逐文件文档；输入不合法时抛出 TagOperationError。 */
function readFileMetadata(file: FileMetadata): FileMetadata {
  try {
    return parseFileMetadata(file);
  } catch (error) {
    throw wrapMetadataError(error, '文件元数据');
  }
}

/** 校验并规范化显示名，保留显示写法；非法时抛出 INVALID_INPUT。 */
function readDisplayName(raw: unknown, label: string): string {
  if (typeof raw !== 'string') {
    throw invalidInput(`${label}必须为字符串`);
  }
  try {
    return normalizeDisplayName(raw);
  } catch (error) {
    throw wrapMetadataError(error, label);
  }
}

/** 把标识文本转为小写规范形式，用于与清单中的标识比较。 */
function canonicalId(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalidInput(`${label}必须为非空字符串`);
  }
  return raw.trim().toLowerCase();
}

/** 按 UTF-16 码元比较标识，与 metadata 中 tagIds 的排序口径一致。 */
function compareIds(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/** 返回去重并按标识升序排列的标签标识数组。 */
function sortUniqueTagIds(tagIds: readonly string[]): string[] {
  return [...new Set(tagIds)].sort(compareIds);
}

/** 判断两个标识数组是否逐项相同。 */
function sameIdSequence(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((id, index) => id === right[index]);
}

/** 核对调用者所见的修订号；不一致时抛出 REVISION_CONFLICT。 */
function assertExpectedRevision(expected: unknown, actual: number, label: string): void {
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 1) {
    throw invalidInput(`${label}修订号必须为正整数`);
  }
  if (expected !== actual) {
    throw new TagOperationError('REVISION_CONFLICT', `${label}已被修改，请重新加载后再试`);
  }
}

/** 取本次变更的 UTC 时间字符串；缺省使用当前时间。 */
function resolveTimestamp(now: Date | undefined): string {
  const date = now ?? new Date();
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw invalidInput('变更时间必须为有效日期');
  }
  return date.toISOString();
}

/** 按标识查找标签，不存在时抛出 TAG_NOT_FOUND。 */
function requireTag(manifest: ProjectManifest, tagId: unknown): Tag {
  const id = canonicalId(tagId, '标签标识');
  const tag = manifest.tags.find((item) => item.id === id);
  if (tag === undefined) {
    throw new TagOperationError('TAG_NOT_FOUND', `标签不存在：${id}`);
  }
  return tag;
}

/** 按标识查找在用标签，不存在或已停用时分别抛出错误。 */
function requireActiveTag(manifest: ProjectManifest, tagId: unknown): Tag {
  const tag = requireTag(manifest, tagId);
  if (tag.retired) {
    throw new TagOperationError('TAG_RETIRED', `标签「${tag.name}」已停用，不能用于新的操作`);
  }
  return tag;
}

/** 在清单中按标识查找快捷组，不存在时抛出 GROUP_NOT_FOUND。 */
function requireGroup(manifest: ProjectManifest, groupId: unknown): TagGroup {
  const id = canonicalId(groupId, '快捷组标识');
  const group = manifest.groups.find((item) => item.id === id);
  if (group === undefined) {
    throw new TagOperationError('GROUP_NOT_FOUND', `快捷组不存在：${id}`);
  }
  return group;
}

/** 检查清单中是否已有同比较键的在用标签。 */
function findActiveTagByKey(manifest: ProjectManifest, nameKey: string): Tag | undefined {
  return manifest.tags.find((tag) => !tag.retired && normalizeName(tag.name) === nameKey);
}

/** 检查清单中是否已有同比较键的快捷组。 */
function findGroupByKey(manifest: ProjectManifest, nameKey: string): TagGroup | undefined {
  return manifest.groups.find((group) => normalizeName(group.name) === nameKey);
}

/**
 * 按显示名查找在用标签；输入按原样计算比较键，不裁剪空白。
 * 未找到时返回 undefined，不新建标签。
 */
export function findActiveTagByName(manifest: ProjectManifest, name: string): Tag | undefined {
  return findActiveTagByKey(manifest, normalizeName(name));
}

/** 返回快捷组内的在用标签标识，按组内顺序排列；停用项不返回。 */
export function getGroupTagIds(manifest: ProjectManifest, groupId: string): string[] {
  const group = requireGroup(manifest, groupId);
  const activeIds = new Set(manifest.tags.filter((tag) => !tag.retired).map((tag) => tag.id));
  return group.tagIds.filter((id) => activeIds.has(id));
}

/**
 * 返回文件上当前可见的在用标签标识：去重、按标识升序、隐藏已停用项的旧引用。
 * 只计算结果，不改文件、不剔除旧引用。
 */
export function getFileActiveTagIds(manifest: ProjectManifest, file: FileMetadata): string[] {
  const activeIds = new Set(manifest.tags.filter((tag) => !tag.retired).map((tag) => tag.id));
  return sortUniqueTagIds(file.tagIds.filter((id) => activeIds.has(id)));
}

/** 校验快捷组成员的合法性：数组、元素为非空字符串、无重复、引用在用标签。 */
function readGroupTagIds(manifest: ProjectManifest, rawTagIds: unknown): string[] {
  if (!Array.isArray(rawTagIds)) {
    throw invalidInput('快捷组成员必须为字符串数组');
  }
  const seen = new Set<string>();
  const tagIds: string[] = [];
  for (const rawTagId of rawTagIds) {
    const tag = requireActiveTag(manifest, rawTagId);
    if (seen.has(tag.id)) {
      throw invalidInput(`快捷组内的标签标识重复：${tag.id}`);
    }
    seen.add(tag.id);
    tagIds.push(tag.id);
  }
  return tagIds;
}

/** 在清单中新增一个标签；同名在用标签已存在时拒绝，已停用标签不阻止复用名称。 */
export function createTag(manifest: ProjectManifest, input: CreateTagInput): TagMutationResult {
  const current = readManifest(manifest);
  assertExpectedRevision(input.expectedRevision, current.revision, '项目清单');
  const name = readDisplayName(input.name, '标签名');
  const nameKey = normalizeName(name);
  const duplicate = findActiveTagByKey(current, nameKey);
  if (duplicate !== undefined) {
    throw new TagOperationError(
      'TAG_NAME_CONFLICT',
      `标签「${duplicate.name}」已存在，请直接使用该标签`,
    );
  }
  const tag: Tag = { id: randomUUID(), name, retired: false };
  const next: ProjectManifest = {
    ...current,
    revision: current.revision + 1,
    updatedAt: resolveTimestamp(input.now),
    tags: [...current.tags, tag],
  };
  return { manifest: next, tag, changed: true };
}

/** 修改在用标签的显示名；遇到其他在用标签同名时拒绝，不合并标签。 */
export function renameTag(manifest: ProjectManifest, input: RenameTagInput): TagMutationResult {
  const current = readManifest(manifest);
  assertExpectedRevision(input.expectedRevision, current.revision, '项目清单');
  const target = requireTag(current, input.tagId);
  if (target.retired) {
    throw new TagOperationError('TAG_RETIRED', `标签「${target.name}」已停用，不能改名`);
  }
  const name = readDisplayName(input.name, '标签名');
  if (name === target.name) {
    return { manifest, tag: target, changed: false };
  }
  const nameKey = normalizeName(name);
  const duplicate = findActiveTagByKey(current, nameKey);
  if (duplicate !== undefined && duplicate.id !== target.id) {
    throw new TagOperationError(
      'TAG_NAME_CONFLICT',
      `标签「${duplicate.name}」已存在，不能重名`,
    );
  }
  const updatedTag: Tag = { ...target, name };
  const next: ProjectManifest = {
    ...current,
    revision: current.revision + 1,
    updatedAt: resolveTimestamp(input.now),
    tags: current.tags.map((tag) => (tag.id === target.id ? updatedTag : tag)),
  };
  return { manifest: next, tag: updatedTag, changed: true };
}

/**
 * 停用标签：保留词典项并标记停用，同时移出所有快捷组。
 * 已停用的标签再次停用不改变任何内容、不推进修订。
 */
export function retireTag(manifest: ProjectManifest, input: RetireTagInput): TagMutationResult {
  const current = readManifest(manifest);
  assertExpectedRevision(input.expectedRevision, current.revision, '项目清单');
  const target = requireTag(current, input.tagId);
  if (target.retired) {
    return { manifest, tag: target, changed: false };
  }
  const retiredTag: Tag = { ...target, retired: true };
  const nextGroups = current.groups.map((group) => {
    if (!group.tagIds.includes(target.id)) {
      return group;
    }
    return { ...group, tagIds: group.tagIds.filter((id) => id !== target.id) };
  });
  const next: ProjectManifest = {
    ...current,
    revision: current.revision + 1,
    updatedAt: resolveTimestamp(input.now),
    tags: current.tags.map((tag) => (tag.id === target.id ? retiredTag : tag)),
    groups: nextGroups,
  };
  return { manifest: next, tag: retiredTag, changed: true };
}

/** 新增快捷组，成员可为空；组名在所有快捷组中唯一。 */
export function createGroup(manifest: ProjectManifest, input: CreateGroupInput): GroupMutationResult {
  const current = readManifest(manifest);
  assertExpectedRevision(input.expectedRevision, current.revision, '项目清单');
  const name = readDisplayName(input.name, '快捷组名');
  const nameKey = normalizeName(name);
  const duplicate = findGroupByKey(current, nameKey);
  if (duplicate !== undefined) {
    throw new TagOperationError(
      'GROUP_NAME_CONFLICT',
      `快捷组「${duplicate.name}」已存在，不能重名`,
    );
  }
  const tagIds = input.tagIds === undefined ? [] : readGroupTagIds(current, input.tagIds);
  const group: TagGroup = { id: randomUUID(), name, tagIds };
  const next: ProjectManifest = {
    ...current,
    revision: current.revision + 1,
    updatedAt: resolveTimestamp(input.now),
    groups: [...current.groups, group],
  };
  return { manifest: next, group, changed: true };
}

/** 修改快捷组名；遇到其他快捷组同名时拒绝。 */
export function renameGroup(manifest: ProjectManifest, input: RenameGroupInput): GroupMutationResult {
  const current = readManifest(manifest);
  assertExpectedRevision(input.expectedRevision, current.revision, '项目清单');
  const target = requireGroup(current, input.groupId);
  const name = readDisplayName(input.name, '快捷组名');
  if (name === target.name) {
    return { manifest, group: target, changed: false };
  }
  const nameKey = normalizeName(name);
  const duplicate = findGroupByKey(current, nameKey);
  if (duplicate !== undefined && duplicate.id !== target.id) {
    throw new TagOperationError(
      'GROUP_NAME_CONFLICT',
      `快捷组「${duplicate.name}」已存在，不能重名`,
    );
  }
  const updatedGroup: TagGroup = { ...target, name };
  const next: ProjectManifest = {
    ...current,
    revision: current.revision + 1,
    updatedAt: resolveTimestamp(input.now),
    groups: current.groups.map((group) => (group.id === target.id ? updatedGroup : group)),
  };
  return { manifest: next, group: updatedGroup, changed: true };
}

/** 整体替换快捷组成员并保持给定顺序；只能引用在用标签，组内标识不重复。 */
export function setGroupTags(manifest: ProjectManifest, input: SetGroupTagsInput): GroupMutationResult {
  const current = readManifest(manifest);
  assertExpectedRevision(input.expectedRevision, current.revision, '项目清单');
  const target = requireGroup(current, input.groupId);
  const tagIds = readGroupTagIds(current, input.tagIds);
  if (sameIdSequence(target.tagIds, tagIds)) {
    return { manifest, group: target, changed: false };
  }
  const updatedGroup: TagGroup = { ...target, tagIds };
  const next: ProjectManifest = {
    ...current,
    revision: current.revision + 1,
    updatedAt: resolveTimestamp(input.now),
    groups: current.groups.map((group) => (group.id === target.id ? updatedGroup : group)),
  };
  return { manifest: next, group: updatedGroup, changed: true };
}

/** 按给定组标识顺序重排全部快捷组；必须恰好包含现有全部组且不重复。 */
export function reorderGroups(manifest: ProjectManifest, input: ReorderGroupsInput): ManifestMutationResult {
  const current = readManifest(manifest);
  assertExpectedRevision(input.expectedRevision, current.revision, '项目清单');
  if (!Array.isArray(input.groupIds)) {
    throw invalidInput('快捷组顺序必须为字符串数组');
  }
  const orderedIds = input.groupIds.map((rawId) => canonicalId(rawId, '快捷组标识'));
  if (orderedIds.length !== current.groups.length || new Set(orderedIds).size !== orderedIds.length) {
    throw invalidInput('快捷组顺序必须恰好包含现有全部快捷组且不重复');
  }
  const groupById = new Map(current.groups.map((group) => [group.id, group]));
  const orderedGroups: TagGroup[] = [];
  for (const id of orderedIds) {
    const group = groupById.get(id);
    if (group === undefined) {
      throw invalidInput(`快捷组顺序包含不存在的快捷组：${id}`);
    }
    orderedGroups.push(group);
  }
  if (sameIdSequence(current.groups.map((group) => group.id), orderedIds)) {
    return { manifest, changed: false };
  }
  const next: ProjectManifest = {
    ...current,
    revision: current.revision + 1,
    updatedAt: resolveTimestamp(input.now),
    groups: orderedGroups,
  };
  return { manifest: next, changed: true };
}

/** 删除快捷组；组内标签与文件赋标不受影响。 */
export function deleteGroup(manifest: ProjectManifest, input: DeleteGroupInput): GroupRemovalResult {
  const current = readManifest(manifest);
  assertExpectedRevision(input.expectedRevision, current.revision, '项目清单');
  const target = requireGroup(current, input.groupId);
  const next: ProjectManifest = {
    ...current,
    revision: current.revision + 1,
    updatedAt: resolveTimestamp(input.now),
    groups: current.groups.filter((group) => group.id !== target.id),
  };
  return { manifest: next, group: target, changed: true };
}

/**
 * 校验逐文件操作的上下文：清单与文件结构、项目归属、清单修订、文件修订与标签引用。
 * 文件上指向不存在标签的引用属于数据异常，拒绝操作；已停用标签的旧引用允许存在。
 */
function readFileContext(
  manifest: ProjectManifest,
  file: FileMetadata,
  revisions: FileMutationRevisions,
): FileContext {
  const currentManifest = readManifest(manifest);
  const currentFile = readFileMetadata(file);
  assertExpectedRevision(revisions.expectedManifestRevision, currentManifest.revision, '项目清单');
  assertExpectedRevision(revisions.expectedFileRevision, currentFile.revision, '文件');
  if (currentFile.projectId !== currentManifest.projectId) {
    throw new TagOperationError('PROJECT_MISMATCH', '文件与项目清单不属于同一项目');
  }
  const knownTagIds = new Set(currentManifest.tags.map((tag) => tag.id));
  for (const tagId of currentFile.tagIds) {
    if (!knownTagIds.has(tagId)) {
      throw new TagOperationError(
        'UNKNOWN_TAG_REFERENCE',
        `文件引用了清单中不存在的标签：${tagId}`,
      );
    }
  }
  return { manifest: currentManifest, file: currentFile, originalManifest: manifest, originalFile: file };
}

/**
 * 生成新的文件元数据：若文件上的标签标识已等于目标在用标签集合（规范结果），
 * 返回原文件且不推进修订；否则以目标集合替换 tagIds 并推进修订，同时剔除旧停用引用。
 * 这里只比较存储的标识数组，因此停用项旧引用即使不改变在用集合，也会在下一次赋标保存时被清理。
 */
function commitFileTagIds(
  context: FileContext,
  nextActiveTagIds: readonly string[],
  now: Date | undefined,
): FileMutationResult {
  if (sameIdSequence(context.file.tagIds, nextActiveTagIds)) {
    return { file: context.originalFile, changed: false };
  }
  const nextFile: FileMetadata = {
    ...context.file,
    revision: context.file.revision + 1,
    updatedAt: resolveTimestamp(now),
    tagIds: [...nextActiveTagIds],
  };
  return { file: nextFile, changed: true };
}

/** 向文件追加标签；已在文件上的标签不重复添加，新标签只能为在用标签。 */
export function assignTagsToFile(
  manifest: ProjectManifest,
  file: FileMetadata,
  input: AssignTagsToFileInput,
): FileMutationResult {
  const context = readFileContext(manifest, file, input);
  if (!Array.isArray(input.tagIds)) {
    throw invalidInput('tagIds 必须为字符串数组');
  }
  const added = input.tagIds.map((rawId) => requireActiveTag(context.manifest, rawId).id);
  const currentActive = getFileActiveTagIds(context.manifest, context.file);
  const nextActive = sortUniqueTagIds([...currentActive, ...added]);
  return commitFileTagIds(context, nextActive, input.now);
}

/** 从文件移除标签；要移除的标签不在文件上或已停用时为幂等操作。 */
export function removeTagsFromFile(
  manifest: ProjectManifest,
  file: FileMetadata,
  input: RemoveTagsFromFileInput,
): FileMutationResult {
  const context = readFileContext(manifest, file, input);
  if (!Array.isArray(input.tagIds)) {
    throw invalidInput('tagIds 必须为字符串数组');
  }
  const removals = new Set(input.tagIds.map((rawId) => requireTag(context.manifest, rawId).id));
  const currentActive = getFileActiveTagIds(context.manifest, context.file);
  const nextActive = currentActive.filter((id) => !removals.has(id));
  return commitFileTagIds(context, nextActive, input.now);
}

/** 用给定的在用标签集合整体替换文件标签；相同集合不推进修订。 */
export function setFileTags(
  manifest: ProjectManifest,
  file: FileMetadata,
  input: SetFileTagsInput,
): FileMutationResult {
  const context = readFileContext(manifest, file, input);
  if (!Array.isArray(input.tagIds)) {
    throw invalidInput('tagIds 必须为字符串数组');
  }
  const nextActive = sortUniqueTagIds(
    input.tagIds.map((rawId) => requireActiveTag(context.manifest, rawId).id),
  );
  return commitFileTagIds(context, nextActive, input.now);
}

/**
 * 按标签名给文件赋标：已有同比较键的在用标签直接复用，否则新建标签；
 * 名称按显示名规则裁剪并拒绝空值与控制字符。清单与文件各自只在有变化时推进修订。
 */
export function assignTagNamesToFile(
  manifest: ProjectManifest,
  file: FileMetadata,
  input: AssignTagNamesToFileInput,
): AssignTagNamesResult {
  const context = readFileContext(manifest, file, input);
  if (!Array.isArray(input.names)) {
    throw invalidInput('标签名列表必须为字符串数组');
  }
  const timestamp = resolveTimestamp(input.now);
  const seenKeys = new Set<string>();
  const resolvedTags: Tag[] = [];
  const createdTags: Tag[] = [];
  for (const rawName of input.names) {
    const displayName = readDisplayName(rawName, '标签名');
    const nameKey = normalizeName(displayName);
    if (seenKeys.has(nameKey)) {
      continue;
    }
    seenKeys.add(nameKey);
    const existing = findActiveTagByKey(context.manifest, nameKey);
    if (existing !== undefined) {
      resolvedTags.push(existing);
      continue;
    }
    const created: Tag = { id: randomUUID(), name: displayName, retired: false };
    createdTags.push(created);
    resolvedTags.push(created);
  }

  const manifestChanged = createdTags.length > 0;
  const nextManifest: ProjectManifest = manifestChanged
    ? {
        ...context.manifest,
        revision: context.manifest.revision + 1,
        updatedAt: timestamp,
        tags: [...context.manifest.tags, ...createdTags],
      }
    : context.originalManifest;

  const currentActive = getFileActiveTagIds(context.manifest, context.file);
  const nextActive = sortUniqueTagIds([...currentActive, ...resolvedTags.map((tag) => tag.id)]);
  const fileResult = commitFileTagIds(context, nextActive, input.now);

  return {
    manifest: nextManifest,
    file: fileResult.file,
    tags: resolvedTags,
    manifestChanged,
    fileChanged: fileResult.changed,
  };
}

/**
 * 按快捷组给文件赋标：把组内标签展开成独立标签写入文件，组的后续变化不影响历史赋标。
 * 已停用或不在组内的引用不参与；组不存在时报 GROUP_NOT_FOUND。
 */
export function assignGroupToFile(
  manifest: ProjectManifest,
  file: FileMetadata,
  input: AssignGroupToFileInput,
): FileMutationResult {
  const context = readFileContext(manifest, file, input);
  const group = requireGroup(context.manifest, input.groupId);
  const currentActive = getFileActiveTagIds(context.manifest, context.file);
  const nextActive = sortUniqueTagIds([...currentActive, ...group.tagIds]);
  return commitFileTagIds(context, nextActive, input.now);
}
