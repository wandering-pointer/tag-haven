/**
 * 工作台共用的展示模型与纯函数。
 * 真实项目模式与内存示例模式都从这里取展示类型与转换函数，界面组件只认这里的数据形状；
 * 两种模式各自负责数据来源（接口或写死的示例），互不混用。
 */

import type { ComputedRef, Ref } from 'vue';
import type { ProjectGroup, ProjectManifest, ProjectTag, PublicFile } from '../api/project';
import { formatByteSize, formatUtcDateTime } from './format';
import { normalizeText, toSpaceSegments } from './normalize';
import { ROOT_SPACE_PATH, ROOT_SPACE_TEXT } from './constants';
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
export type DropPayload = { kind: 'tag'; tagId: string } | { kind: 'group'; groupId: string };

/** 工作台对外暴露的状态与操作；真实模式与示例模式都实现这个接口。 */
export interface WorkspaceController {
  /** 当前模式。 */
  mode: 'real' | 'demo';
  /** 查询文本，与查询编辑器双向绑定。 */
  queryText: Ref<string>;
  /** 当前空间范围；null 表示全部空间。 */
  selectedSpace: Ref<string | null>;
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
  /** 空间树。 */
  spaceTree: ComputedRef<SpaceNode>;
  /** 可选空间路径（不含根），供查询编辑器当候选项。 */
  spaceOptions: ComputedRef<string[]>;
  /** 在用标签名，供查询编辑器当候选项。 */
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
  /** 详情面板文件上的在用标签。 */
  activeFileTags: ComputedRef<ProjectTag[]>;
  /** 详情面板的预览状态。 */
  preview: ComputedRef<PreviewState>;
  /** 在用标签及其文件数。 */
  tagsInUse: ComputedRef<TagWithCount[]>;
  /** 快捷组及其展开后的标签。 */
  groupsWithTags: ComputedRef<GroupWithTags[]>;
  /** 是否正在执行操作。 */
  busy: ComputedRef<boolean>;
  /** 是否还有下一页。 */
  hasMore: ComputedRef<boolean>;
  /** 切换某个文件行的选中状态。 */
  toggleSelect: (fileId: string) => void;
  /** 选中或取消选中当前结果里的全部文件。 */
  toggleSelectAllVisible: () => void;
  /** 把详情面板切到某个文件。 */
  setActiveFile: (fileId: string) => void;
  /** 给选中的文件赋一个已有标签。 */
  assignTagToSelection: (tagId: string) => void;
  /** 给选中的文件赋一个快捷组。 */
  assignGroupToSelection: (groupId: string) => void;
  /** 手输赋标：提交当前输入。 */
  submitDraft: () => void;
  /** 拖拽赋标：只作用在松手的那一行。 */
  dropOnFile: (fileId: string, payload: DropPayload) => void;
  /** 解除当前文件上的一个标签。 */
  removeActiveTag: (tagId: string) => void;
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

/** 文件所在空间是否等于或位于目标空间之下。 */
export function isSpaceUnder(fileSpace: string, target: string): boolean {
  const fileSegments = toSpaceSegments(fileSpace);
  const targetSegments = toSpaceSegments(target);
  if (fileSegments.length < targetSegments.length) {
    return false;
  }
  return targetSegments.every((segment, index) => fileSegments[index] === segment);
}

/** 统计每个空间（含后代）的文件数。 */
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

/** 把一组空间路径整理成树；根节点代表文件根。 */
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

/** 词典里的在用标签。 */
export function activeTagsOf(manifest: ProjectManifest): ProjectTag[] {
  return manifest.tags.filter((tag) => !tag.retired);
}

/** 在用标签及其文件数。 */
export function tagCountsOf(
  manifest: ProjectManifest,
  files: ReadonlyArray<{ tagIds: string[] }>,
): TagWithCount[] {
  return activeTagsOf(manifest).map((tag) => ({
    tag,
    fileCount: files.filter((file) => file.tagIds.includes(tag.id)).length,
  }));
}

/** 快捷组及其展开后的在用标签，按组内顺序。 */
export function groupsOf(manifest: ProjectManifest): GroupWithTags[] {
  const active = new Map(activeTagsOf(manifest).map((tag) => [tag.id, tag]));
  return manifest.groups.map((group: ProjectGroup) => ({
    group,
    tags: group.tagIds
      .map((tagId) => active.get(tagId))
      .filter((tag): tag is ProjectTag => tag !== undefined),
  }));
}

/** 空间候选项（不含根），按比较键排序。 */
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
    return '未知';
  }
  const bytes = Number(sizeBytes);
  return Number.isFinite(bytes) ? formatByteSize(bytes) : '未知';
}

/** 时间文案：统一按 UTC 展示，解析不了时原样返回。 */
export function timeTextOf(iso: string | null): string {
  return iso === null ? '未知' : formatUtcDateTime(iso);
}

/** 把逐文件视图转成列表行。 */
export function toFileRow(file: PublicFile, manifest: ProjectManifest, previewable: boolean): FileRowItem {
  const directory = parentDirectoryOf(file.relativePath);
  const nameById = new Map(activeTagsOf(manifest).map((tag) => [tag.id, tag.name]));
  return {
    id: file.fileId,
    name: fileNameOf(file.relativePath),
    spaceText: directory === ROOT_SPACE_PATH ? ROOT_SPACE_TEXT : directory,
    sizeText: sizeTextOf(file.observation?.sizeBytes ?? null),
    updatedText: timeTextOf(file.updatedAt),
    tags: file.tagIds
      .filter((tagId) => nameById.has(tagId))
      .map((tagId) => ({ id: tagId, name: nameById.get(tagId) ?? '' })),
    present: file.present,
    previewable,
  };
}

/** 把逐文件视图转成详情面板数据。 */
export function toDetailFile(file: PublicFile, previewable: boolean): DetailFile {
  const detail: DetailFile = {
    id: file.fileId,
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

/** 文件上的在用标签，按清单顺序。 */
export function activeTagsOfFile(manifest: ProjectManifest, tagIds: ReadonlyArray<string>): ProjectTag[] {
  const active = new Map(activeTagsOf(manifest).map((tag) => [tag.id, tag]));
  return tagIds
    .map((tagId) => active.get(tagId))
    .filter((tag): tag is ProjectTag => tag !== undefined);
}
