/**
 * 标签、快捷组与文件赋标的领域纯函数。
 *
 * 本模块只计算新的清单与逐文件元数据：不读写磁盘、不访问数据库、不持有项目状态，
 * 也不修改任何入参。所有可预期失败抛出 `TagOperationError`，携带错误类别、HTTP 状态码
 * 与中文消息，由接入层统一转换为响应。
 *
 * 规则依据见 docs/设计/元数据模型.md 与 docs/设计/写入与恢复.md：
 * - 标签与快捷组名按 `normalizeName` 的比较键判重，保留显示写法；显式改名遇到同名直接拒绝。
 * - 清单标签是预设，删除时从清单物理移除并移出快捷组。文件拥有独立的标签文本，不随预设变化。
 * - 每个变更都核对调用者所见修订；没有语义变化时返回原对象与 `changed: false`，不推进修订。
 */

import { randomUUID } from 'node:crypto';

import {
  MetadataValidationError,
  normalizeDisplayName,
  normalizeFileTags,
  normalizeName,
  parseFileMetadata,
  parseProjectManifest,
  parseTagColor,
  type FileMetadata,
  type ProjectManifest,
  type Tag,
  type TagColor,
  type TagGroup,
} from '../lib/metadata.js';

/** 业务错误可用的 HTTP 状态码。 */
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

/** 备注中禁止的控制字符：除制表、换行与回车外的全部 C0/C1 控制字符。 */
const NOTE_FORBIDDEN_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** 标签与快捷组领域操作的可预期错误类别。 */
export type TagOperationErrorCode =
  | 'INVALID_INPUT'
  | 'REVISION_CONFLICT'
  | 'TAG_NOT_FOUND'
  | 'TAG_NAME_CONFLICT'
  | 'PROJECT_MISMATCH'
  | 'GROUP_NOT_FOUND'
  | 'GROUP_NAME_CONFLICT';

/** 每个错误类别对应的 HTTP 状态码，供接入层统一映射。 */
const ERROR_STATUS_CODES: Readonly<Record<TagOperationErrorCode, number>> = {
  INVALID_INPUT: HTTP_BAD_REQUEST,
  REVISION_CONFLICT: HTTP_CONFLICT,
  TAG_NOT_FOUND: HTTP_NOT_FOUND,
  TAG_NAME_CONFLICT: HTTP_CONFLICT,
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

/** 新增或改名标签的结果。 */
export interface TagMutationResult extends ManifestMutationResult {
  /** 操作涉及的标签；未变更时为当前清单中的该标签。 */
  tag: Tag;
}

/** 删除标签的结果。 */
export interface TagRemovalResult extends ManifestMutationResult {
  /** 被删除的预设标签。 */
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
  /** 可选的标签配色；省略时不设置颜色。 */
  color?: TagColor;
  /** 调用者所见的项目清单修订，必须与当前一致。 */
  expectedRevision: number;
  /** 本次变更的 UTC 时间，缺省取当前时间。 */
  now?: Date;
}

/** 标签改名的入参。 */
export interface RenameTagInput {
  tagId: string;
  /** 新的显示名；省略时只改颜色，保持原名称。 */
  name?: string;
  /** 新的标签配色；省略时保持原颜色。 */
  color?: TagColor;
  expectedRevision: number;
  now?: Date;
}

/** 删除标签的入参。 */
export interface DeleteTagInput {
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

/** 修改文件备注的入参；备注只核对文件修订，不涉及清单修订。 */
export interface SetFileNoteInput {
  /** 新的备注文本；去首尾空白后为空表示清除备注。 */
  note: string;
  expectedFileRevision: number;
  now?: Date;
}

/** 向文件追加标签的入参。 */
export interface AssignTagsToFileInput extends FileMutationRevisions {
  tags: readonly string[];
}

/** 从文件移除标签的入参。 */
export interface RemoveTagsFromFileInput extends FileMutationRevisions {
  tags: readonly string[];
}

/** 替换文件全部标签的入参。 */
export interface SetFileTagsInput extends FileMutationRevisions {
  tags: readonly string[];
}

/** 重排文件标签顺序的入参：必须恰好是当前文件标签集合的一个排列。 */
export interface ReorderFileTagsInput extends FileMutationRevisions {
  /** 新顺序；必须恰好是当前文件标签集合的一个排列。 */
  tags: readonly string[];
}

/** 按标签名给文件赋标的入参。 */
export interface AssignTagNamesToFileInput extends FileMutationRevisions {
  /** 手动输入的标签名；不要求对应预设，也不会新建预设。 */
  names: readonly string[];
}

/** 按快捷组给文件赋标的入参。 */
export interface AssignGroupToFileInput extends FileMutationRevisions {
  groupId: string;
}

/** 逐文件操作的内部上下文：已规范化的清单、文件以及原始入参。 */
interface FileContext {
  manifest: ProjectManifest;
  file: FileMetadata;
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

/** 校验并规范化标签颜色，不修改入参；非法时抛出 INVALID_INPUT。 */
function readTagColor(raw: unknown): TagColor {
  try {
    return parseTagColor(raw);
  } catch (error) {
    throw wrapMetadataError(error, '标签颜色');
  }
}

/** 判断两份标签颜色是否逐字段相同；均未设置视为相同。 */
function sameTagColor(left: TagColor | undefined, right: TagColor | undefined): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return (
    left.base === right.base &&
    left.light.bg === right.light.bg &&
    left.light.fg === right.light.fg &&
    left.dark.bg === right.dark.bg &&
    left.dark.fg === right.dark.fg
  );
}

/** 把标识文本转为小写规范形式，用于与清单中的标识比较。 */
function canonicalId(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalidInput(`${label}必须为非空字符串`);
  }
  return raw.trim().toLowerCase();
}

/** 判断两个标识或显示名序列是否逐项相同。 */
function sameSequence(left: readonly string[], right: readonly string[]): boolean {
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

/** 在清单中按标识查找快捷组，不存在时抛出 GROUP_NOT_FOUND。 */
function requireGroup(manifest: ProjectManifest, groupId: unknown): TagGroup {
  const id = canonicalId(groupId, '快捷组标识');
  const group = manifest.groups.find((item) => item.id === id);
  if (group === undefined) {
    throw new TagOperationError('GROUP_NOT_FOUND', `快捷组不存在：${id}`);
  }
  return group;
}

/** 检查清单中是否已有同比较键的预设标签。 */
function findTagByKey(manifest: ProjectManifest, nameKey: string): Tag | undefined {
  return manifest.tags.find((tag) => normalizeName(tag.name) === nameKey);
}

/** 检查清单中是否已有同比较键的快捷组。 */
function findGroupByKey(manifest: ProjectManifest, nameKey: string): TagGroup | undefined {
  return manifest.groups.find((group) => normalizeName(group.name) === nameKey);
}

/**
 * 按显示名查找预设标签；输入按原样计算比较键，不裁剪空白。
 * 未找到时返回 undefined，不新建标签。
 */
export function findTagByName(manifest: ProjectManifest, name: string): Tag | undefined {
  return findTagByKey(manifest, normalizeName(name));
}

/** 返回快捷组内的标签标识，按组内顺序排列。 */
export function getGroupTagIds(manifest: ProjectManifest, groupId: string): string[] {
  const group = requireGroup(manifest, groupId);
  return [...group.tagIds];
}

/** 校验快捷组成员的合法性：数组、元素为非空字符串、无重复、引用清单中的预设标签。 */
function readGroupTagIds(manifest: ProjectManifest, rawTagIds: unknown): string[] {
  if (!Array.isArray(rawTagIds)) {
    throw invalidInput('快捷组成员必须为字符串数组');
  }
  const seen = new Set<string>();
  const tagIds: string[] = [];
  for (const rawTagId of rawTagIds) {
    const tag = requireTag(manifest, rawTagId);
    if (seen.has(tag.id)) {
      throw invalidInput(`快捷组内的标签标识重复：${tag.id}`);
    }
    seen.add(tag.id);
    tagIds.push(tag.id);
  }
  return tagIds;
}

/** 在清单中新增一个标签；同名标签已存在时拒绝。 */
export function createTag(manifest: ProjectManifest, input: CreateTagInput): TagMutationResult {
  const current = readManifest(manifest);
  assertExpectedRevision(input.expectedRevision, current.revision, '项目清单');
  const name = readDisplayName(input.name, '标签名');
  const nameKey = normalizeName(name);
  const duplicate = findTagByKey(current, nameKey);
  if (duplicate !== undefined) {
    throw new TagOperationError(
      'TAG_NAME_CONFLICT',
      `标签「${duplicate.name}」已存在，请直接使用该标签`,
    );
  }
  const color = input.color === undefined ? undefined : readTagColor(input.color);
  const tag: Tag = { id: randomUUID(), name };
  if (color !== undefined) {
    tag.color = color;
  }
  const next: ProjectManifest = {
    ...current,
    revision: current.revision + 1,
    updatedAt: resolveTimestamp(input.now),
    tags: [...current.tags, tag],
  };
  return { manifest: next, tag, changed: true };
}

/**
 * 修改标签：名称与颜色都可选，但至少要提供一项；只给颜色时保持原名称。
 * 改名遇到其他标签同名时拒绝，不合并标签；名称与颜色都未变化时不推进修订。
 */
export function renameTag(manifest: ProjectManifest, input: RenameTagInput): TagMutationResult {
  const current = readManifest(manifest);
  assertExpectedRevision(input.expectedRevision, current.revision, '项目清单');
  const target = requireTag(current, input.tagId);
  const providesName = input.name !== undefined;
  const providesColor = input.color !== undefined;
  if (!providesName && !providesColor) {
    throw invalidInput('至少提供标签名称或颜色');
  }
  const name = providesName ? readDisplayName(input.name, '标签名') : target.name;
  const color = providesColor ? readTagColor(input.color) : target.color;
  if (name === target.name && sameTagColor(target.color, color)) {
    return { manifest, tag: target, changed: false };
  }
  const nameKey = normalizeName(name);
  if (name !== target.name) {
    const duplicate = findTagByKey(current, nameKey);
    if (duplicate !== undefined && duplicate.id !== target.id) {
      throw new TagOperationError(
        'TAG_NAME_CONFLICT',
        `标签「${duplicate.name}」已存在，不能重名`,
      );
    }
  }
  const updatedTag: Tag = { ...target, name };
  if (color !== undefined) {
    updatedTag.color = color;
  }
  const next: ProjectManifest = {
    ...current,
    revision: current.revision + 1,
    updatedAt: resolveTimestamp(input.now),
    tags: current.tags.map((tag) => (tag.id === target.id ? updatedTag : tag)),
  };
  return { manifest: next, tag: updatedTag, changed: true };
}

/**
 * 修改文件备注：备注去首尾空白，空文本表示清除备注字段；内容未变化时不推进修订。
 * 只核对文件修订与项目归属，不要求调用方提供清单修订；保留标签、观察值与来源。
 */
export function setFileNote(
  manifest: ProjectManifest,
  file: FileMetadata,
  input: SetFileNoteInput,
): FileMutationResult {
  const currentManifest = readManifest(manifest);
  const currentFile = readFileMetadata(file);
  assertExpectedRevision(input.expectedFileRevision, currentFile.revision, '文件');
  if (currentFile.projectId !== currentManifest.projectId) {
    throw new TagOperationError('PROJECT_MISMATCH', '文件与项目清单不属于同一项目');
  }
  if (typeof input.note !== 'string') {
    throw invalidInput('备注必须为字符串');
  }
  const trimmedNote = input.note.trim();
  if (NOTE_FORBIDDEN_CONTROL_PATTERN.test(trimmedNote)) {
    throw invalidInput('备注不能包含控制字符');
  }
  const nextNote = trimmedNote.length === 0 ? undefined : trimmedNote;
  if (nextNote === currentFile.note) {
    return { file, changed: false };
  }
  const nextFile: FileMetadata = {
    ...currentFile,
    revision: currentFile.revision + 1,
    updatedAt: resolveTimestamp(input.now),
    tags: [...currentFile.tags],
  };
  if (nextNote === undefined) {
    delete nextFile.note;
  } else {
    nextFile.note = nextNote;
  }
  return { file: nextFile, changed: true };
}

/**
 * 删除标签：从清单中物理移除该预设，同时移出所有快捷组。
 * 只改清单与快捷组，不改动任何文件上的标签；标签不存在时报 TAG_NOT_FOUND。
 */
export function deleteTag(manifest: ProjectManifest, input: DeleteTagInput): TagRemovalResult {
  const current = readManifest(manifest);
  assertExpectedRevision(input.expectedRevision, current.revision, '项目清单');
  const target = requireTag(current, input.tagId);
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
    tags: current.tags.filter((tag) => tag.id !== target.id),
    groups: nextGroups,
  };
  return { manifest: next, tag: target, changed: true };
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

/** 整体替换快捷组成员并保持给定顺序；只能引用清单中的预设标签，组内标识不重复。 */
export function setGroupTags(manifest: ProjectManifest, input: SetGroupTagsInput): GroupMutationResult {
  const current = readManifest(manifest);
  assertExpectedRevision(input.expectedRevision, current.revision, '项目清单');
  const target = requireGroup(current, input.groupId);
  const tagIds = readGroupTagIds(current, input.tagIds);
  if (sameSequence(target.tagIds, tagIds)) {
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
  if (sameSequence(current.groups.map((group) => group.id), orderedIds)) {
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

/** 校验项目归属、清单与文件修订。文件上的标签无需匹配预设。 */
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
  return { manifest: currentManifest, file: currentFile, originalFile: file };
}

/** 复用存储层的名称规则，先保留文件已有写法，再按输入顺序补充新标签。 */
function readFileTags(tags: readonly string[], existing: readonly string[] = []): string[] {
  if (!Array.isArray(tags)) {
    throw invalidInput('文件标签必须为字符串数组');
  }
  try {
    return normalizeFileTags([...existing, ...tags]);
  } catch (error) {
    throw wrapMetadataError(error, '文件标签');
  }
}

/** 仅在显示名或展示顺序变化时生成新文件，保留原有文件身份及其他属性。 */
function commitFileTags(
  context: FileContext,
  tags: string[],
  now: Date | undefined,
): FileMutationResult {
  if (sameSequence(context.file.tags, tags)) {
    return { file: context.originalFile, changed: false };
  }
  const nextFile: FileMetadata = {
    ...context.file,
    revision: context.file.revision + 1,
    updatedAt: resolveTimestamp(now),
    tags,
  };
  return { file: nextFile, changed: true };
}

/** 向文件追加标签文本，不对清单中的预设做增删改。 */
export function assignTagsToFile(
  manifest: ProjectManifest,
  file: FileMetadata,
  input: AssignTagsToFileInput,
): FileMutationResult {
  const context = readFileContext(manifest, file, input);
  return commitFileTags(context, readFileTags(input.tags, context.file.tags), input.now);
}

/** 按规范化名称移除标签，忽略文件上不存在的名称。 */
export function removeTagsFromFile(
  manifest: ProjectManifest,
  file: FileMetadata,
  input: RemoveTagsFromFileInput,
): FileMutationResult {
  const context = readFileContext(manifest, file, input);
  const removals = new Set(readFileTags(input.tags).map(normalizeName));
  const tags = context.file.tags.filter((name) => !removals.has(normalizeName(name)));
  return commitFileTags(context, tags, input.now);
}

/** 用指定顺序和显示写法整体替换文件标签，空数组表示清空。 */
export function setFileTags(
  manifest: ProjectManifest,
  file: FileMetadata,
  input: SetFileTagsInput,
): FileMutationResult {
  const context = readFileContext(manifest, file, input);
  return commitFileTags(context, readFileTags(input.tags), input.now);
}

/**
 * 只调整文件已有标签的先后顺序：输入必须恰好是当前标签集合的一个排列，
 * 不允许新增、缺失、重复或改写显示写法；顺序未变化时不推进修订。
 */
export function reorderFileTags(
  manifest: ProjectManifest,
  file: FileMetadata,
  input: ReorderFileTagsInput,
): FileMutationResult {
  const context = readFileContext(manifest, file, input);
  const currentFile = context.file;
  if (!Array.isArray(input.tags)) {
    throw invalidInput('文件标签必须为字符串数组');
  }
  const currentNames = new Set(currentFile.tags);
  if (input.tags.length !== currentFile.tags.length) {
    throw invalidInput('重排标签必须恰好包含当前文件的全部标签，不能新增、移除或重复');
  }
  const orderedTags: string[] = [];
  const seenNames = new Set<string>();
  for (const rawTag of input.tags) {
    if (typeof rawTag !== 'string') {
      throw invalidInput('文件标签必须为字符串数组');
    }
    if (!currentNames.has(rawTag) || seenNames.has(rawTag)) {
      throw invalidInput('重排标签只能精确重排当前文件标签，不能新增、移除、改名或重复');
    }
    seenNames.add(rawTag);
    orderedTags.push(rawTag);
  }
  return commitFileTags(context, orderedTags, input.now);
}

/** 手输名称与直接赋标共用规则，不创建、复活或改写清单中的预设。 */
export function assignTagNamesToFile(
  manifest: ProjectManifest,
  file: FileMetadata,
  input: AssignTagNamesToFileInput,
): FileMutationResult {
  return assignTagsToFile(manifest, file, { ...input, tags: input.names });
}

/**
 * 按快捷组给文件赋标：把组内标签展开成独立标签写入文件，组的后续变化不影响历史赋标。
 * 按组内顺序解析当前预设名称；组不存在时报 GROUP_NOT_FOUND。
 */
export function assignGroupToFile(
  manifest: ProjectManifest,
  file: FileMetadata,
  input: AssignGroupToFileInput,
): FileMutationResult {
  const context = readFileContext(manifest, file, input);
  const group = requireGroup(context.manifest, input.groupId);
  const names = group.tagIds.map((id) => requireTag(context.manifest, id).name);
  return commitFileTags(context, readFileTags(names, context.file.tags), input.now);
}
