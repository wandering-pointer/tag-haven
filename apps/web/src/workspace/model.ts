/**
 * 工作台共用的展示模型与纯函数。
 * 真实项目模式与内存示例模式都从这里取展示类型与转换函数，界面组件只认这里的数据形状；
 * 两种模式各自负责数据来源（接口或写死的示例），互不混用。
 */

import type { ComputedRef, Ref } from 'vue';
import { t } from '../i18n';
import type { BrowsingState } from './useBrowsing';
import type { ProjectGroup, ProjectManifest, ProjectTag, PublicFile } from '../api/project';
import { formatByteSize, formatLocalDateTime } from './format';
import {
  normalizeText,
  PATH_SEPARATOR,
  sanitizeTagName,
  toQuotedLeaf,
  toSpaceSegments,
} from './normalize';
import type { DragPayload } from './dragState';
import { ROOT_SPACE_PATH, currentSpaceText, rootSpaceText } from './constants';
import type {
  DetailFile,
  Feedback,
  FileRowItem,
  GroupWithTags,
  PreviewState,
  SpaceNode,
  TagWithCount,
} from './types';

/** 一次赋标或解除操作给用户看的结果。 */
export interface AssignOutcome {
  /** 是否成功；失败时 message 是给用户看的原因。 */
  ok: boolean;
  /** 结果文案。 */
  message: string;
}

/** 拖拽载荷落到文件行上时交给上层的内容。 */
export type DropPayload = DragPayload;

/** 文件标签按名称修改，不依赖预设身份。 */
export type AssignMode = 'append' | 'remove' | 'replace';

/** 按同名文件去重后的真实标签使用量。 */
export interface UsedTag {
  /** 第一次出现的显示名。 */
  name: string;
  /** 使用该标签的文件数。 */
  count: number;
}

/** 工作台对外暴露的状态与操作；真实模式与示例模式都实现这个接口。 */
export interface WorkspaceController {
  /** 两种模式共用同一组浏览控件。 */
  browsing: ComputedRef<BrowsingState>;
  browse: (patch: Partial<BrowsingState>) => void;
  saveNote: (id: string, note: string) => Promise<boolean>;
  addSpace: (path: string) => Promise<boolean>;
  /** 当前模式。 */
  mode: 'real' | 'demo';
  /** 查询文本，与查询编辑器双向绑定。 */
  queryText: Ref<string>;
  /** 当前目录范围；默认根目录（空串），null 表示不限制目录。 */
  selectedSpace: Ref<string | null>;
  /** 定位到当前文件所在目录并保留选择。 */
  revealDirectory: () => void;
  /** 是否只显示没有任何标签的文件；与查询条件、目录范围取交集。 */
  untagged: Ref<boolean>;
  /** 设置是否只看无标签文件；变化后回到第一页并重新筛选。 */
  setUntagged: (value: boolean) => void;
  /** 选中的文件标识。 */
  selectedIds: Ref<string[]>;
  /** 详情面板正在展示的文件标识。 */
  activeFileId: Ref<string | null>;
  /** 手输赋标的输入内容。 */
  tagDraft: Ref<string>;
  /** 最近一次操作反馈。 */
  feedback: Ref<Feedback | null>;
  /** 解析查询失败时的原因。 */
  queryError: ComputedRef<string | null>;
  /** 目录树。 */
  spaceTree: ComputedRef<SpaceNode>;
  /** 可选目录路径（不含根），供查询编辑器当候选项。 */
  spaceOptions: ComputedRef<string[]>;
  /** 预设与文件标签名，供查询编辑器当候选项。 */
  tagOptions: ComputedRef<string[]>;
  /** 当前结果里的文件行。 */
  rows: ComputedRef<FileRowItem[]>;
  /** 当前结果里的文件数。 */
  visibleCount: ComputedRef<number>;
  /** 全部文件数。 */
  totalCount: ComputedRef<number>;
  /** 选中的文件数。 */
  selectedCount: ComputedRef<number>;
  /** 选中文件是否覆盖了当前结果里的全部文件。 */
  allVisibleSelected: ComputedRef<boolean>;
  /** 详情面板的文件。 */
  activeFile: ComputedRef<DetailFile | null>;
  /** 详情面板文件上的标签。 */
  activeFileTags: ComputedRef<ProjectTag[]>;
  /** 详情面板的预览状态。 */
  preview: ComputedRef<PreviewState>;
  /** 实际文件携带的所有标签，不依赖预设。 */
  usedTags: ComputedRef<UsedTag[]>;
  /** 预设标签及其同名文件数。 */
  tagsInUse: ComputedRef<TagWithCount[]>;
  /** 快捷组及其展开后的标签。 */
  groupsWithTags: ComputedRef<GroupWithTags[]>;
  /** 是否正在执行操作。 */
  busy: ComputedRef<boolean>;
  /** 是否还有下一页。 */
  hasMore: ComputedRef<boolean>;
  /** 切换某个文件行的选中状态。 */
  toggleSelect: (fileId: string) => void;
  /** 整体替换选中的文件标识；用于独占选中、范围选中与批量选择。 */
  setSelection: (ids: string[]) => void;
  /** 选中或取消选中当前结果里的全部文件。 */
  toggleSelectAllVisible: () => void;
  /** 把详情面板切到某个文件。 */
  setActiveFile: (fileId: string) => void;
  /** 重命名文件原件；成功返回 true，失败原因见 feedback。 */
  renameFile: (fileId: string, name: string) => Promise<boolean>;
  /** 永久删除文件原件与元数据；成功返回 true，失败原因见 feedback。 */
  deleteFile: (fileId: string) => Promise<boolean>;
  /**
   * 按给定顺序保存文件标签；`tags` 必须恰好是当前文件标签的一个排列。
   * 成功返回 true，并把文件、列表行与详情立即更新为新顺序。
   */
  reorderTags: (fileId: string, tags: string[]) => Promise<boolean>;
  /** 给选中的文件追加一个预设标签。 */
  assignTagToSelection: (tagId: string) => void;
  /** 给选中的文件追加一个快捷组展开后的标签。 */
  assignGroupToSelection: (groupId: string) => void;
  /** 为快捷组添加新标签：已有同名预设则加入，否则先创建；成功返回 true。 */
  addTagToGroup: (groupId: string, name: string) => Promise<boolean>;
  /** 手输赋标：提交当前输入。 */
  submitDraft: () => void;
  /** 拖拽赋标：只作用在松手的那一行。 */
  dropOnFile: (fileId: string, payload: DropPayload) => void;
  /** 默认为选中项，显式指定文件时仅操作指定文件。 */
  applyNames: (names: string[], mode?: AssignMode, fileIds?: string[]) => Promise<boolean>;
  /** 以标签精确条件替换当前查询；当前已是同一筛选时清空查询。 */
  filterByTag: (name: string) => void;
  /** 把当前查询替换为某个标签的精确筛选（不做切换）。 */
  searchByTag: (name: string) => void;
  /** 按名称解除文件标签。 */
  removeTagFromFile: (fileId: string, name: string) => void;
  /** 解除当前文件上的一个标签。 */
  removeActiveTag: (name: string) => void;
  /** 载入下一页。 */
  loadMore: () => void;
}

/** 按业务更新时间降序、文件标识升序比较。 */
export function compareByUpdatedAt(
  left: { updatedAt: string; fileId: string },
  right: { updatedAt: string; fileId: string },
): number {
  if (left.updatedAt !== right.updatedAt) {
    return left.updatedAt < right.updatedAt ? 1 : -1;
  }
  return left.fileId < right.fileId ? -1 : left.fileId > right.fileId ? 1 : 0;
}

/** 取相对路径的父目录；根层文件返回空串。 */
export function parentDirectoryOf(relativePath: string): string {
  const index = relativePath.lastIndexOf('/');
  return index === -1 ? '' : relativePath.slice(0, index);
}

/** 取相对路径的文件名。 */
export function fileNameOf(relativePath: string): string {
  return relativePath.slice(relativePath.lastIndexOf('/') + 1);
}

/** 文件所在目录是否等于或位于目标目录之下。 */
export function isSpaceUnder(fileSpace: string, target: string): boolean {
  const fileSegments = toSpaceSegments(fileSpace);
  const targetSegments = toSpaceSegments(target);
  if (fileSegments.length < targetSegments.length) {
    return false;
  }
  return targetSegments.every((segment, index) => fileSegments[index] === segment);
}

/** 统计每个目录（含后代）的文件数。 */
export function countFilesBySpace(files: ReadonlyArray<{ relativePath: string }>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of files) {
    let current = parentDirectoryOf(file.relativePath);
    for (;;) {
      counts.set(current, (counts.get(current) ?? 0) + 1);
      if (current === ROOT_SPACE_PATH) {
        break;
      }
      current = parentDirectoryOf(current);
    }
  }
  return counts;
}

/** 把一组目录路径整理成树；根节点代表文件根目录。 */
export function buildSpaceTree(
  spaces: ReadonlyArray<string>,
  counts: ReadonlyMap<string, number>,
  rootName: string,
): SpaceNode {
  const root: SpaceNode = {
    path: ROOT_SPACE_PATH,
    name: rootName,
    children: [],
    fileCount: counts.get(ROOT_SPACE_PATH) ?? 0,
  };
  for (const space of spaces) {
    const segments = space.split('/').filter((segment) => segment !== '');
    let node = root;
    let currentPath = ROOT_SPACE_PATH;
    for (const segment of segments) {
      currentPath = currentPath === ROOT_SPACE_PATH ? segment : `${currentPath}/${segment}`;
      let child = node.children.find((item) => item.path === currentPath);
      if (!child) {
        child = {
          path: currentPath,
          name: segment,
          children: [],
          fileCount: counts.get(currentPath) ?? 0,
        };
        node.children.push(child);
      }
      node = child;
    }
  }
  sortTree(root);
  return root;
}

/** 目录按比较键排序，根节点除外。 */
function sortTree(node: SpaceNode): void {
  node.children.sort((left, right) => {
    const leftKey = normalizeText(left.name);
    const rightKey = normalizeText(right.name);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  for (const child of node.children) {
    sortTree(child);
  }
}

/** 词典里的预设标签。 */
export function presetTagsOf(manifest: ProjectManifest): ProjectTag[] {
  return manifest.tags;
}

/**
 * 校验并按比较键去重，保留首个显示名。
 * 空数组只允许显式替换（清空标签）；追加与移除没有名称时返回 null。
 */
export function cleanNames(names: string[], mode: AssignMode): string[] | null {
  const unique = new Map<string, string>();
  for (const raw of names) {
    const name = sanitizeTagName(raw);
    if (!name) return null;
    const key = normalizeText(name);
    if (!unique.has(key)) unique.set(key, name);
  }
  return unique.size || mode === 'replace' ? [...unique.values()] : null;
}

/** 每个文件仅计一次，删除、改名或移除预设不影响文件标签。 */
export function usedTagsOf(files: ReadonlyArray<Pick<PublicFile, 'tags'>>): UsedTag[] {
  const counts = new Map<string, UsedTag>();
  for (const file of files) {
    const seen = new Set<string>();
    for (const name of file.tags) {
      const key = normalizeText(name);
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = counts.get(key) ?? { name, count: 0 };
      entry.count += 1;
      counts.set(key, entry);
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));
}

/** 预设名称与实际文件标签都可以作为查询与快速筛选候选，按比较键去重。 */
export function tagOptionsOf(manifest: ProjectManifest, used: UsedTag[]): string[] {
  const options = new Map<string, string>();
  for (const tag of presetTagsOf(manifest)) {
    const key = normalizeText(tag.name);
    if (!options.has(key)) {
      options.set(key, tag.name);
    }
  }
  for (const tag of used) {
    const key = normalizeText(tag.name);
    if (!options.has(key)) {
      options.set(key, tag.name);
    }
  }
  return [...options.values()];
}

/**
 * 标签筛选文本：把名称写成带引号转义的 `tag:` 精确条件。
 * 名称里的空格、运算符与引号都必须转义，避免被解析成别的条件。
 */
export function tagFilterTextOf(name: string): string {
  return `tag:${toQuotedLeaf(name.trim())}`;
}

/** 判断当前查询文本是否正是这个标签的精确筛选。 */
export function isTagFilterActive(queryText: string, name: string): boolean {
  const target = tagFilterTextOf(name);
  const current = queryText.trim();
  if (current === target) {
    return true;
  }
  // 也接受未加引号的等价简单写法，保持激活态与用户手输查询一致。
  return target === `tag:"${name.trim()}"` && current === `tag:${name.trim()}`;
}

/** 点击标签筛选后的查询文本：当前已是该标签筛选时清空，否则替换为精确条件。 */
export function nextQueryTextForTag(queryText: string, name: string): string {
  return isTagFilterActive(queryText, name) ? '' : tagFilterTextOf(name);
}

/** 预设标签及其同名文件数。 */
export function tagCountsOf(
  manifest: ProjectManifest,
  used: UsedTag[],
): TagWithCount[] {
  const counts = new Map(used.map(({ name, count }) => [normalizeText(name), count]));
  return presetTagsOf(manifest).map((tag) => ({
    tag,
    fileCount: counts.get(normalizeText(tag.name)) ?? 0,
  }));
}

/** 快捷组及其展开后的预设标签，按组内顺序。 */
export function groupsOf(manifest: ProjectManifest): GroupWithTags[] {
  const presets = new Map(presetTagsOf(manifest).map((tag) => [tag.id, tag]));
  return manifest.groups.map((group: ProjectGroup) => ({
    group,
    tags: group.tagIds
      .map((tagId) => presets.get(tagId))
      .filter((tag): tag is ProjectTag => tag !== undefined),
  }));
}

/** 目录候选项（不含根），按比较键排序。 */
export function spaceOptionsOf(spaces: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const options: string[] = [];
  for (const space of spaces) {
    if (space !== ROOT_SPACE_PATH && !seen.has(space)) {
      seen.add(space);
      options.push(space);
    }
  }
  return options.sort((left, right) => {
    const leftKey = normalizeText(left);
    const rightKey = normalizeText(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
}

/** 大小文案：接口给的是十进制字符串，解析不了时显示「未知」。 */
export function sizeTextOf(sizeBytes: string | null): string {
  if (sizeBytes === null) {
    return t('common.unknown');
  }
  const bytes = Number(sizeBytes);
  return Number.isFinite(bytes) ? formatByteSize(bytes) : t('common.unknown');
}

/** 时间文案：按本地时区展示，解析不了时原样返回。 */
export function timeTextOf(iso: string | null): string {
  return iso === null ? t('common.unknown') : formatLocalDateTime(iso);
}

/**
 * 生成原件缩略图的刷新键：由原件修改时间与字节大小组成。
 * 原件缺失或没有观察值时返回空串，表示当前不需要缩略图。
 */
export function thumbnailKeyOf(
  observation: { modifiedAt: string; sizeBytes: string } | undefined,
  present: boolean,
): string {
  if (!present || observation === undefined) {
    return '';
  }
  return `${observation.modifiedAt}|${observation.sizeBytes}`;
}

/** 判断两个标签名序列是否同序（按比较键，不区分大小写与全半角）。 */
export function sameTagOrder(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((name, index) => normalizeText(name) === normalizeText(right[index] ?? ''))
  );
}

/**
 * 判断新的标签顺序是否恰好是当前文件标签的一个排列：
 * 不能增删、重复或改写名称集合，只允许调整顺序。
 */
export function isTagPermutation(current: readonly string[], next: readonly string[]): boolean {
  if (current.length !== next.length) {
    return false;
  }
  const currentKeys = new Set(current.map((name) => normalizeText(name)));
  const nextKeys = new Set(next.map((name) => normalizeText(name)));
  if (currentKeys.size !== current.length || nextKeys.size !== next.length) {
    return false;
  }
  for (const key of nextKeys) {
    if (!currentKeys.has(key)) {
      return false;
    }
  }
  return true;
}

/**
 * 列表行显示的所在目录文案。
 * 按当前所选目录截去前缀：直属文件显示「当前目录」，后代文件显示剩余相对目录；
 * 未限定目录（scope 为 null）时显示完整目录，根层文件显示「根目录」。
 */
export function spaceTextOf(directory: string, scope: string | null): string {
  if (scope === null) {
    return directory === ROOT_SPACE_PATH ? rootSpaceText() : directory;
  }
  if (!isSpaceUnder(directory, scope)) {
    return directory === ROOT_SPACE_PATH ? rootSpaceText() : directory;
  }
  // 按原始分段截取，保留真实大小写与写法，不用规范化比较键展示。
  const directorySegments = directory.split(PATH_SEPARATOR).filter((item) => item !== '');
  const scopeSegments = scope.split(PATH_SEPARATOR).filter((item) => item !== '');
  const rest = directorySegments.slice(scopeSegments.length).join(PATH_SEPARATOR);
  return rest === '' ? currentSpaceText() : rest;
}

/** 把逐文件视图转成列表行；`spaceScope` 是当前所选目录，用来截去所在目录前缀。 */
export function toFileRow(
  file: PublicFile,
  previewable: boolean,
  spaceScope: string | null = null,
): FileRowItem {
  const directory = parentDirectoryOf(file.relativePath);
  return {
    id: file.fileId,
    relativePath: file.relativePath,
    name: fileNameOf(file.relativePath),
    spaceText: spaceTextOf(directory, spaceScope),
    sizeText: sizeTextOf(file.observation?.sizeBytes ?? null),
    updatedText: timeTextOf(file.updatedAt),
    thumbnailKey: thumbnailKeyOf(file.observation, file.present),
    tags: fileTagsOf(file.tags),
    present: file.present,
    previewable,
  };
}

/** 把逐文件视图转成详情面板数据。 */
export function toDetailFile(file: PublicFile, previewable: boolean): DetailFile {
  const detail: DetailFile = {
    note: file.note,
    id: file.fileId,
    relativePath: file.relativePath,
    name: fileNameOf(file.relativePath),
    space: parentDirectoryOf(file.relativePath),
    sizeText: sizeTextOf(file.observation?.sizeBytes ?? null),
    modifiedText: timeTextOf(file.observation?.modifiedAt ?? null),
    updatedText: timeTextOf(file.updatedAt),
    present: file.present,
    previewable,
  };
  if (file.source) {
    detail.source = {
      title: file.source.title,
      url: file.source.url,
      capturedText: timeTextOf(file.source.capturedAt),
    };
  }
  return detail;
}

/** 文件标签展示键就是名称，不用预设 ID 回查或过滤。 */
export function fileTagsOf(names: ReadonlyArray<string>): ProjectTag[] {
  return names.map((name) => ({ id: name, name }));
}
